// The stand-in's data and identity: RDS instances and subnet groups (Query, lists named per type), IAM roles, instance
// profiles, users and their access keys and inline policies (Query, from us-east-1), Secrets Manager's secrets with
// their versions and staging labels (AWSCURRENT, AWSPREVIOUS and a caller's own; a request's token becomes the version
// it makes, once), listed by name prefix, ACM's certificates, CloudWatch Logs' log groups (JSON 1.1), and S3's buckets
// and objects (REST, XML). An RDS instance made with ManageMasterUserPassword gets its credentials as a Secrets Manager
// secret RDS keeps (rds!db-…), as AWS does; a certificate stays PENDING_VALIDATION until the test says its DNS records
// are in place. ListSecrets answers what it held minutes ago while the test says it lags, as AWS's may. A role or an
// instance profile (and a role added to one) is seen by ECS and EC2 only IAM_SETTLE_MS after it is made (`seenAt`),
// as AWS's take seconds to; a role is deleted only once no policy or instance profile holds it, as IAM refuses.
import { createHash } from "node:crypto";

import { xmlOf } from "../xml.js";
import { fault, listOf, matchesPattern, required, tagsOfList } from "./wire.js";

const ENGINE_PORTS = Object.freeze({ postgres: 5432, mariadb: 3306, mysql: 3306 });
const IAM_SETTLE_MS = 10_000;
const RETENTION_DAYS = new Set([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653]);
const S3_NAMESPACE = "http://s3.amazonaws.com/doc/2006-03-01/";
const members = (items) => ({ member: items });
const keyValues = (tags) => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));

/** CloudWatch Logs' log groups (JSON 1.1), with their retention and tags. @param {any} world @param {Map<string, any>} logGroups */
function standInLogs(world, logGroups) {
  const logGroupArn = (group) => `arn:aws:logs:${world.region}:${world.account}:log-group:${group.name}`;
  return {
    CreateLogGroup: (body) => {
      const name = required(body, "logGroupName");
      if (logGroups.has(name)) throw fault(400, "ResourceAlreadyExistsException", "The specified log group already exists");
      logGroups.set(name, { name, retention: null, tags: body.tags ?? {} });
      return {};
    },
    PutRetentionPolicy: (body) => {
      const group = logGroups.get(required(body, "logGroupName"));
      if (!group) throw fault(400, "ResourceNotFoundException", "The specified log group does not exist.");
      if (!RETENTION_DAYS.has(Number(body.retentionInDays))) throw fault(400, "InvalidParameterException", "1 validation error detected: Value at 'retentionInDays' failed to satisfy constraint");
      group.retention = Number(body.retentionInDays);
      return {};
    },
    DescribeLogGroups: (body) => ({
      logGroups: [...logGroups.values()].filter((one) => one.name.startsWith(body.logGroupNamePrefix ?? "")).map((one) => ({
        logGroupName: one.name, arn: `${logGroupArn(one)}:*`, logGroupArn: logGroupArn(one), ...(one.retention ? { retentionInDays: one.retention } : {})
      }))
    }),
    ListTagsForResource: (body) => {
      const group = [...logGroups.values()].find((one) => logGroupArn(one) === required(body, "resourceArn"));
      if (!group) throw fault(400, "ResourceNotFoundException", "The specified resource does not exist.");
      return { tags: { ...group.tags } };
    }
  };
}

/** @param {any} world */
function createStandInData(world) {
  const at = () => world.now().getTime() / 1000;
  const databases = new Map();
  const subnetGroups = new Map();
  const roles = new Map();
  const profiles = new Map();
  const users = new Map();
  const secrets = new Map();
  const certificates = new Map();
  const logGroups = new Map();
  const buckets = new Map();
  /** Bucket names other AWS accounts hold. */
  const othersBuckets = new Set();

  // --- RDS --------------------------------------------------------------------------------------------------------

  const databaseView = (db) => ({
    DBInstanceIdentifier: db.id, DBInstanceArn: db.arn, DBInstanceClass: db.instanceClass, Engine: db.engine, DBInstanceStatus: db.status, MasterUsername: db.user,
    DBName: db.dbName, MultiAZ: db.multiAz, PubliclyAccessible: false, StorageEncrypted: true,
    ...(db.status === "available" || db.endpoint ? { Endpoint: { Address: `${db.id}.c0standin.${world.region}.rds.amazonaws.com`, Port: ENGINE_PORTS[db.engine], HostedZoneId: "Z2R2ITUGPM61AM" } } : {}),
    ...(db.secret ? { MasterUserSecret: { SecretArn: db.secret, SecretStatus: "active", KmsKeyId: `arn:aws:kms:${world.region}:${world.account}:key/standin` } } : {}),
    VpcSecurityGroups: { VpcSecurityGroupMembership: db.groups.map((VpcSecurityGroupId) => ({ VpcSecurityGroupId, Status: "active" })) },
    DBSubnetGroup: { DBSubnetGroupName: db.subnetGroup },
    PendingModifiedValues: db.pending,
    TagList: { Tag: keyValues(db.tags) }
  });
  const databaseOf = (id) => [...databases.values()].find((db) => db.id === id || db.arn === id) ?? (() => {
    throw fault(404, "DBInstanceNotFound", `DBInstance ${id} not found.`);
  })();

  const rds = {
    CreateDBSubnetGroup: (params) => {
      const name = required(params, "DBSubnetGroupName");
      if (subnetGroups.has(name)) throw fault(400, "DBSubnetGroupAlreadyExists", `The DB subnet group '${name}' already exists.`);
      const ids = listOf(params.SubnetIds, "SubnetIdentifier");
      if (ids.length < 2 || !ids.every(world.network.subnetExists)) throw fault(400, "DBSubnetGroupDoesNotCoverEnoughAZs", "The DB subnet group doesn't meet Availability Zone (AZ) coverage requirement.");
      subnetGroups.set(name, { name, subnets: ids, tags: tagsOfList(listOf(params.Tags, "Tag")) });
      return { DBSubnetGroup: { DBSubnetGroupName: name, SubnetGroupStatus: "Complete" } };
    },
    CreateDBInstance: (params) => {
      const id = required(params, "DBInstanceIdentifier");
      if (!/^[a-z][a-z0-9-]{0,62}$/u.test(id) || id.endsWith("-") || id.includes("--")) throw fault(400, "InvalidParameterValue", "The parameter DBInstanceIdentifier is not a valid identifier.");
      if (databases.has(id)) throw fault(400, "DBInstanceAlreadyExists", "DB instance already exists");
      const engine = required(params, "Engine");
      if (!ENGINE_PORTS[engine]) throw fault(400, "InvalidParameterValue", `Invalid DB engine: ${engine}`);
      if (params.ManageMasterUserPassword === "true" && params.MasterUserPassword) throw fault(400, "InvalidParameterCombination", "You can't specify MasterUserPassword and ManageMasterUserPassword together.");
      if (params.ManageMasterUserPassword !== "true" && !params.MasterUserPassword) throw fault(400, "InvalidParameterValue", "The parameter MasterUserPassword is not a valid password.");
      if (!subnetGroups.has(params.DBSubnetGroupName)) throw fault(404, "DBSubnetGroupNotFoundFault", `DB subnet group '${params.DBSubnetGroupName}' does not exist.`);
      const groups = listOf(params.VpcSecurityGroupIds, "VpcSecurityGroupId");
      if (!groups.every(world.network.groupExists)) throw fault(400, "InvalidParameterValue", "Invalid security group");
      const db = {
        id, arn: `arn:aws:rds:${world.region}:${world.account}:db:${id}`, instanceClass: required(params, "DBInstanceClass"), engine, status: "creating", user: required(params, "MasterUsername"),
        dbName: params.DBName, multiAz: params.MultiAZ === "true", groups, subnetGroup: params.DBSubnetGroupName, pending: undefined, endpoint: false,
        tags: tagsOfList(listOf(params.Tags, "Tag")), secret: null
      };
      if (params.ManageMasterUserPassword === "true") {
        db.secret = putSecret(`rds!db-${world.id("x").slice(2)}`, JSON.stringify({ username: db.user, password: `standin-${world.seq}` }), { "aws:rds:primaryDBInstanceArn": db.arn }).arn;
      }
      databases.set(id, db);
      return { DBInstance: databaseView(db) };
    },
    DescribeDBInstances: (params) => {
      if (params.DBInstanceIdentifier) return { DBInstances: { DBInstance: [databaseView(databaseOf(params.DBInstanceIdentifier))] } };
      const all = [...databases.values()];
      const start = Number(params.Marker ?? 0);
      const size = Number(params.MaxRecords ?? 100);
      const page = all.slice(start, start + size);
      return { DBInstances: { DBInstance: page.map(databaseView) }, ...(start + size < all.length ? { Marker: String(start + size) } : {}) };
    },
    ModifyDBInstance: (params) => {
      const db = databaseOf(required(params, "DBInstanceIdentifier"));
      if (db.status !== "available") throw fault(400, "InvalidDBInstanceState", `Database instance is not in available state.`);
      db.pending = {
        ...(params.DBInstanceClass && params.DBInstanceClass !== db.instanceClass ? { DBInstanceClass: params.DBInstanceClass } : {}),
        ...(params.MultiAZ !== undefined && (params.MultiAZ === "true") !== db.multiAz ? { MultiAZ: params.MultiAZ === "true" } : {})
      };
      if (params.ApplyImmediately === "true" && Object.keys(db.pending).length > 0) db.status = "modifying";
      return { DBInstance: databaseView(db) };
    },
    DeleteDBInstance: (params) => {
      const db = databaseOf(required(params, "DBInstanceIdentifier"));
      if (params.SkipFinalSnapshot !== "true" && !params.FinalDBSnapshotIdentifier) {
        throw fault(400, "InvalidParameterCombination", "FinalDBSnapshotIdentifier is required unless SkipFinalSnapshot is specified.");
      }
      db.status = "deleting";
      db.finalSnapshot = params.FinalDBSnapshotIdentifier ?? null;
      return { DBInstance: databaseView(db) };
    }
  };

  // --- IAM --------------------------------------------------------------------------------------------------------

  const iamArn = (kind, path, name) => `arn:aws:iam::${world.account}:${kind}${path ?? "/"}${name}`;
  const noSuch = (what, name) => fault(404, "NoSuchEntity", `The ${what} with name ${name} cannot be found.`);
  const exists = (what, name) => fault(409, "EntityAlreadyExists", `${what} with name ${name} already exists.`);
  const roleView = (role) => ({
    Path: role.path, RoleName: role.name, RoleId: role.id, Arn: role.arn, CreateDate: new Date(role.created).toISOString(), AssumeRolePolicyDocument: encodeURIComponent(role.trust),
    Tags: members(keyValues(role.tags))
  });
  const roleOf = (name) => roles.get(name) ?? (() => { throw noSuch("role", name); })();
  const profileOf = (name) => profiles.get(name) ?? (() => { throw noSuch("instance profile", name); })();

  const iam = {
    GetRole: (params) => ({ Role: roleView(roleOf(params.RoleName)) }),
    // ListRoles answers no tags, as IAM's doesn't.
    ListRoles: (params) => ({
      Roles: members([...roles.values()].filter((role) => role.path.startsWith(params.PathPrefix ?? "/")).map((role) => ({ ...roleView(role), Tags: undefined }))),
      IsTruncated: false
    }),
    CreateRole: (params) => {
      const name = required(params, "RoleName");
      if (roles.has(name)) throw exists("Role", name);
      const role = {
        name, path: params.Path ?? "/", id: world.id("AROA").toUpperCase(), arn: iamArn("role", params.Path, name), created: world.now().getTime(),
        trust: required(params, "AssumeRolePolicyDocument"), policies: new Map(), tags: tagsOfList(listOf(params.Tags, "member"))
      };
      JSON.parse(role.trust);
      roles.set(name, role);
      return { Role: roleView(role) };
    },
    PutRolePolicy: (params) => {
      const role = roleOf(params.RoleName);
      const document = required(params, "PolicyDocument");
      const parsed = JSON.parse(document);
      if (!Array.isArray(parsed.Statement)) throw fault(400, "MalformedPolicyDocument", "Syntax errors in policy.");
      // A role's inline policies together hold at most 10,240 characters, white space not counted.
      const others = [...role.policies].filter(([name]) => name !== params.PolicyName).map(([, one]) => one);
      if ([...others, document].join("").replace(/\s/gu, "").length > 10_240) throw fault(409, "LimitExceeded", `Maximum policy size of 10240 bytes exceeded for role ${role.name}`);
      role.policies.set(required(params, "PolicyName"), document);
      return {};
    },
    DeleteRolePolicy: (params) => {
      const role = roleOf(params.RoleName);
      if (!role.policies.delete(params.PolicyName)) throw noSuch("role policy", params.PolicyName);
      return {};
    },
    ListRolePolicies: (params) => ({ PolicyNames: members([...roleOf(params.RoleName).policies.keys()]), IsTruncated: false }),
    DeleteRole: (params) => {
      const role = roleOf(params.RoleName);
      if (role.policies.size > 0) throw fault(409, "DeleteConflict", "Cannot delete entity, must delete policies first.");
      if ([...profiles.values()].some((profile) => profile.roles.includes(role.name))) throw fault(409, "DeleteConflict", "Cannot delete entity, must remove roles from instance profile first.");
      roles.delete(role.name);
      return {};
    },
    GetRolePolicy: (params) => {
      const role = roles.get(params.RoleName) ?? (() => { throw noSuch("role", params.RoleName); })();
      const document = role.policies.get(params.PolicyName);
      if (!document) throw noSuch("role policy", params.PolicyName);
      return { RoleName: role.name, PolicyName: params.PolicyName, PolicyDocument: encodeURIComponent(document) };
    },
    GetInstanceProfile: (params) => ({ InstanceProfile: profileView(profileOf(params.InstanceProfileName)) }),
    CreateInstanceProfile: (params) => {
      const name = required(params, "InstanceProfileName");
      if (profiles.has(name)) throw exists("Instance Profile", name);
      const profile = {
        name, path: params.Path ?? "/", arn: iamArn("instance-profile", params.Path, name), created: world.now().getTime(), roleAdded: null, roles: [],
        tags: tagsOfList(listOf(params.Tags, "member"))
      };
      profiles.set(name, profile);
      return { InstanceProfile: profileView(profile) };
    },
    AddRoleToInstanceProfile: (params) => {
      const profile = profileOf(params.InstanceProfileName);
      if (!roles.has(params.RoleName)) throw noSuch("role", params.RoleName);
      if (profile.roles.length > 0) throw fault(409, "LimitExceeded", "Cannot exceed quota for InstanceSessionsPerInstanceProfile: 1");
      profile.roles.push(params.RoleName);
      profile.roleAdded = world.now().getTime();
      return {};
    },
    RemoveRoleFromInstanceProfile: (params) => {
      const profile = profileOf(params.InstanceProfileName);
      if (!profile.roles.includes(params.RoleName)) throw noSuch("role", params.RoleName);
      profile.roles = profile.roles.filter((name) => name !== params.RoleName);
      return {};
    },
    DeleteInstanceProfile: (params) => {
      const profile = profileOf(params.InstanceProfileName);
      if (profile.roles.length > 0) throw fault(409, "DeleteConflict", "Cannot delete entity, must remove roles from instance profile first.");
      profiles.delete(profile.name);
      return {};
    },
    GetUser: (params) => {
      const user = users.get(params.UserName) ?? (() => { throw noSuch("user", params.UserName); })();
      return { User: { UserName: user.name, Path: user.path, Arn: user.arn, UserId: user.id, Tags: members(keyValues(user.tags)) } };
    },
    CreateUser: (params) => {
      const name = required(params, "UserName");
      if (users.has(name)) throw exists("User", name);
      const user = { name, path: params.Path ?? "/", arn: iamArn("user", params.Path, name), id: world.id("AIDA").toUpperCase(), keys: [], policies: new Map(), tags: tagsOfList(listOf(params.Tags, "member")) };
      users.set(name, user);
      return { User: { UserName: name, Path: user.path, Arn: user.arn, UserId: user.id } };
    },
    PutUserPolicy: (params) => {
      const user = users.get(params.UserName) ?? (() => { throw noSuch("user", params.UserName); })();
      JSON.parse(required(params, "PolicyDocument"));
      user.policies.set(required(params, "PolicyName"), params.PolicyDocument);
      return {};
    },
    ListAccessKeys: (params) => {
      const user = users.get(params.UserName) ?? (() => { throw noSuch("user", params.UserName); })();
      return { AccessKeyMetadata: members(user.keys.map((AccessKeyId) => ({ UserName: user.name, AccessKeyId, Status: "Active" }))), IsTruncated: false };
    },
    CreateAccessKey: (params) => {
      const user = users.get(params.UserName) ?? (() => { throw noSuch("user", params.UserName); })();
      if (user.keys.length >= 2) throw fault(409, "LimitExceeded", "Cannot exceed quota for AccessKeysPerUser: 2");
      const id = `AKIA${world.id("K").slice(2).toUpperCase().padStart(16, "0")}`;
      user.keys.push(id);
      return { AccessKey: { UserName: user.name, AccessKeyId: id, Status: "Active", SecretAccessKey: createHash("sha256").update(id).digest("base64").slice(0, 40) } };
    },
    DeleteAccessKey: (params) => {
      const user = users.get(params.UserName) ?? (() => { throw noSuch("user", params.UserName); })();
      if (!user.keys.includes(params.AccessKeyId)) throw noSuch("access key", params.AccessKeyId);
      user.keys = user.keys.filter((key) => key !== params.AccessKeyId);
      return {};
    },
    DeleteUserPolicy: (params) => {
      const user = users.get(params.UserName) ?? (() => { throw noSuch("user", params.UserName); })();
      if (!user.policies.delete(params.PolicyName)) throw noSuch("user policy", params.PolicyName);
      return {};
    },
    DeleteUser: (params) => {
      const user = users.get(params.UserName) ?? (() => { throw noSuch("user", params.UserName); })();
      if (user.keys.length > 0 || user.policies.size > 0) throw fault(409, "DeleteConflict", "Cannot delete entity, must delete policies and access keys first.");
      users.delete(user.name);
      return {};
    }
  };
  const profileView = (profile) => ({
    InstanceProfileName: profile.name, Path: profile.path, Arn: profile.arn, CreateDate: new Date(profile.created).toISOString(),
    Roles: members(profile.roles.map((name) => roleView(roles.get(name)))), Tags: members(keyValues(profile.tags))
  });

  /**
   * Whether ECS or EC2 sees a role, or an instance profile and the role in it, by its ARN at `at` (ms): made, and added,
   * IAM_SETTLE_MS before. @param {string} arn @param {number} at
   */
  function seenAt(arn, at) {
    const settled = (made) => made !== null && made <= at - IAM_SETTLE_MS;
    const role = [...roles.values()].find((one) => one.arn === arn);
    if (role) return settled(role.created);
    const profile = [...profiles.values()].find((one) => one.arn === arn);
    return Boolean(profile) && settled(profile.created) && settled(profile.roleAdded) && profile.roles.every((name) => settled(roles.get(name)?.created ?? null));
  }

  /** The spec a machine's user data names, as the machine reads it (checked against its SHA-256), or why it can't. */
  function specAt(place) {
    const [, bucket, key, sha256] = /^s3:\/\/([^/]+)\/(\S+) ([0-9a-f]{64})$/u.exec(String(place ?? "")) ?? [];
    const body = bucket ? buckets.get(bucket)?.objects.get(key)?.body : null;
    if (!body) return { problem: `the service spec ${place ?? "(none named)"} isn't in S3` };
    if (createHash("sha256").update(body).digest("hex") !== sha256) return { problem: `the service spec at s3://${bucket}/${key} isn't the one its user data names` };
    return { spec: JSON.parse(body.toString("utf8")), resource: `arn:aws:s3:::${bucket}/${key}` };
  }

  /** Whether a role's inline policies let it do an action on a resource (Allow statements only). */
  function roleMay(roleArn, action, resource) {
    const role = [...roles.values()].find((one) => one.arn === roleArn);
    if (!role) return false;
    return [...role.policies.values()].some((document) => JSON.parse(document).Statement.some((statement) => statement.Effect === "Allow"
      && [statement.Action].flat().some((pattern) => matchesPattern(pattern, action))
      && [statement.Resource].flat().some((pattern) => matchesPattern(pattern, resource))));
  }

  // --- Secrets Manager ----------------------------------------------------------------------------------------------

  // A request's token becomes the version it makes, as Secrets Manager's ClientRequestToken does: 32 to 64 characters.
  const TOKEN = /^.{32,64}$/su;
  const refuse = (code, message) => Object.assign(fault(400, code, message), { messageKey: "Message" });
  // ListSecrets answers what it held when the lag began, while it lags (lagSecretList).
  let listedBefore = null;

  function putSecret(name, value, tags, token = null) {
    const secret = { name, arn: `arn:aws:secretsmanager:${world.region}:${world.account}:secret:${name}-${world.id("s").slice(-6)}`, tags, versions: [], deleted: null, changed: at() };
    secrets.set(name, secret);
    addVersion(secret, value, token);
    return secret;
  }
  /** A new version, AWSCURRENT: the one it was before AWSPREVIOUS. */
  function addVersion(secret, value, token = null) {
    const id = token ?? `${world.id("v").slice(2).padStart(8, "0")}-0000-4000-8000-000000000000`;
    for (const one of secret.versions) {
      const was = one.stages.includes("AWSCURRENT");
      one.stages = one.stages.filter((stage) => stage !== "AWSPREVIOUS" && stage !== "AWSCURRENT");
      if (was) one.stages.push("AWSPREVIOUS");
    }
    secret.versions.push({ id, value, stages: ["AWSCURRENT"], created: at() });
    secret.changed = at();
    return id;
  }
  /** The version a request's token made before: the same value answers it again, another is refused. */
  function replayOf(secret, token, value) {
    if (token === undefined || token === null) return null;
    if (!TOKEN.test(String(token))) throw refuse("InvalidParameterException", "ClientRequestToken must be 32 to 64 characters.");
    const made = secret?.versions.find((one) => one.id === token) ?? null;
    if (made && made.value !== value) throw refuse("ResourceExistsException", "You can't modify an existing version, you can only create a new version.");
    return made;
  }
  const secretOf = (id) => secrets.get(id) ?? [...secrets.values()].find((one) => one.arn === id) ?? (() => {
    throw refuse("ResourceNotFoundException", "Secrets Manager can't find the specified secret.");
  })();
  const liveSecretOf = (id) => {
    const secret = secretOf(id);
    if (secret.deleted) throw refuse("InvalidRequestException", "You can't perform this operation on the secret because it was marked for deletion.");
    return secret;
  };
  const stagesOf = (secret) => Object.fromEntries(secret.versions.filter((one) => one.stages.length > 0).map((one) => [one.id, [...one.stages]]));
  const tagList = (secret) => Object.entries(secret.tags).map(([Key, Value]) => ({ Key, Value }));
  const listEntry = (secret) => ({
    ARN: secret.arn, Name: secret.name, Tags: tagList(secret), LastChangedDate: secret.changed, SecretVersionsToStages: stagesOf(secret),
    ...(secret.deleted ? { DeletedDate: secret.deleted } : {})
  });

  const secretsmanager = {
    CreateSecret: (body) => {
      const name = required(body, "Name");
      const value = required(body, "SecretString");
      if (secrets.has(name)) {
        const made = replayOf(secrets.get(name), body.ClientRequestToken, value);
        if (made) return { ARN: secrets.get(name).arn, Name: name, VersionId: made.id };
        throw refuse("ResourceExistsException", `The operation failed because the secret ${name} already exists.`);
      }
      replayOf(null, body.ClientRequestToken, value);
      const secret = putSecret(name, value, Object.fromEntries((body.Tags ?? []).map((tag) => [tag.Key, tag.Value])), body.ClientRequestToken ?? null);
      return { ARN: secret.arn, Name: name, VersionId: secret.versions.at(-1).id };
    },
    PutSecretValue: (body) => {
      const secret = liveSecretOf(required(body, "SecretId"));
      const value = required(body, "SecretString");
      const made = replayOf(secret, body.ClientRequestToken, value);
      const id = made ? made.id : addVersion(secret, value, body.ClientRequestToken ?? null);
      return { ARN: secret.arn, Name: secret.name, VersionId: id, VersionStages: [...secret.versions.find((one) => one.id === id).stages] };
    },
    GetSecretValue: (body) => {
      const secret = liveSecretOf(required(body, "SecretId"));
      const stage = body.VersionStage ?? (body.VersionId ? null : "AWSCURRENT");
      const version = secret.versions.find((one) => (body.VersionId === undefined || one.id === body.VersionId) && (!stage || one.stages.includes(stage)));
      if (!version) throw refuse("ResourceNotFoundException", `Secrets Manager can't find the specified secret value for ${stage ? `staging label: ${stage}` : `VersionId: ${body.VersionId}`}`);
      return { ARN: secret.arn, Name: secret.name, VersionId: version.id, SecretString: version.value, VersionStages: [...version.stages], CreatedDate: version.created };
    },
    DescribeSecret: (body) => {
      const secret = secretOf(required(body, "SecretId"));
      return {
        ARN: secret.arn, Name: secret.name, Tags: tagList(secret), LastChangedDate: secret.changed, VersionIdsToStages: stagesOf(secret),
        ...(secret.deleted ? { DeletedDate: secret.deleted } : {})
      };
    },
    // By name prefix alone (STAND-IN ONLY: AWS filters by description, tags and more), a page at a time, without what
    // waits out its deletion unless asked.
    ListSecrets: (body) => {
      const filters = body.Filters ?? [];
      if (filters.some((one) => one.Key !== "name")) throw refuse("InvalidParameterException", "The stand-in filters secrets by name alone.");
      const prefixes = filters.flatMap((one) => one.Values ?? []);
      const max = Number(body.MaxResults ?? 100);
      if (!Number.isInteger(max) || max < 1 || max > 100) throw refuse("InvalidParameterException", "MaxResults is 1 to 100.");
      const all = (listedBefore ?? [...secrets.values()].map(listEntry))
        .filter((one) => (body.IncludePlannedDeletion === true || !one.DeletedDate) && (prefixes.length === 0 || prefixes.some((prefix) => one.Name.startsWith(prefix))));
      const from = body.NextToken ? Number(body.NextToken) : 0;
      return { SecretList: structuredClone(all.slice(from, from + max)), ...(from + max < all.length ? { NextToken: String(from + max) } : {}) };
    },
    TagResource: (body) => {
      const secret = liveSecretOf(required(body, "SecretId"));
      for (const tag of body.Tags ?? []) secret.tags[tag.Key] = tag.Value;
      secret.changed = at();
      return {};
    },
    UntagResource: (body) => {
      const secret = liveSecretOf(required(body, "SecretId"));
      for (const key of body.TagKeys ?? []) delete secret.tags[key];
      secret.changed = at();
      return {};
    },
    // A label moves to a version, and off the one it is on only when the request names that one (RemoveFromVersionId).
    UpdateSecretVersionStage: (body) => {
      const secret = liveSecretOf(required(body, "SecretId"));
      const stage = required(body, "VersionStage");
      const holder = secret.versions.find((one) => one.stages.includes(stage)) ?? null;
      const target = body.MoveToVersionId === undefined ? null : secret.versions.find((one) => one.id === body.MoveToVersionId);
      if (body.MoveToVersionId !== undefined && !target) throw refuse("ResourceNotFoundException", `Secrets Manager can't find version ${body.MoveToVersionId}.`);
      if (body.RemoveFromVersionId !== undefined && holder?.id !== body.RemoveFromVersionId) {
        throw refuse("InvalidParameterException", `The staging label ${stage} is not attached to version ${body.RemoveFromVersionId}.`);
      }
      if (target && holder && holder !== target && body.RemoveFromVersionId === undefined) {
        throw refuse("InvalidParameterException", `The staging label ${stage} is attached to version ${holder.id}: name it as RemoveFromVersionId to move it.`);
      }
      if (stage === "AWSCURRENT" && !target) throw refuse("InvalidParameterException", "AWSCURRENT moves to another version; it can't be removed.");
      if (holder && holder !== target && body.RemoveFromVersionId !== undefined) holder.stages = holder.stages.filter((one) => one !== stage);
      if (target && !target.stages.includes(stage)) {
        // AWSCURRENT moved: the version it was on is AWSPREVIOUS.
        if (stage === "AWSCURRENT" && holder) {
          for (const one of secret.versions) one.stages = one.stages.filter((label) => label !== "AWSPREVIOUS");
          holder.stages.push("AWSPREVIOUS");
        }
        target.stages.push(stage);
      }
      secret.changed = at();
      return { ARN: secret.arn, Name: secret.name };
    },
    RestoreSecret: (body) => {
      const secret = secretOf(required(body, "SecretId"));
      secret.deleted = null;
      secret.changed = at();
      return { ARN: secret.arn, Name: secret.name };
    },
    DeleteSecret: (body) => {
      const secret = secretOf(required(body, "SecretId"));
      if (secret.deleted) throw refuse("InvalidRequestException", "You can't perform this operation on the secret because it was already scheduled for deletion.");
      const days = Number(body.RecoveryWindowInDays ?? 30);
      if (days < 7 || days > 30) throw refuse("InvalidParameterException", "The recovery window must be 7 to 30 days.");
      secret.deleted = at();
      secret.changed = at();
      return { ARN: secret.arn, Name: secret.name, DeletionDate: secret.deleted + days * 86400 };
    }
  };

  /**
   * A secret's value as ECS or a machine reads it (a JSON key of a version, or the whole of it when the key is empty;
   * the version named, or the current one), or why it can't be.
   * @returns {{ value?: string, problem?: string }}
   */
  function readSecretKey(arn, key, versionId) {
    const secret = [...secrets.values()].find((one) => one.arn === arn);
    if (!secret) return { problem: `secret ${arn} not found` };
    if (secret.deleted) return { problem: `secret ${secret.name} is marked for deletion` };
    const version = versionId ? secret.versions.find((one) => one.id === versionId) : secret.versions.find((one) => one.stages.includes("AWSCURRENT"));
    if (!version) return { problem: `version ${versionId} of ${secret.name} not found` };
    if (!key) return { value: version.value };
    let value;
    try {
      value = JSON.parse(version.value)[key];
    } catch {
      return { problem: `${secret.name} is not JSON, so it has no key ${key}` };
    }
    return typeof value === "string" ? { value } : { problem: `key ${key} not in ${secret.name}` };
  }

  // --- ACM and CloudWatch Logs ----------------------------------------------------------------------------------------

  /** Domains whose validation records the owner has put in place. */
  const validated = new Set();
  const certificateView = (one) => ({
    CertificateArn: one.arn, DomainName: one.domain, Status: one.status, Type: "AMAZON_ISSUED", SubjectAlternativeNames: [one.domain], CreatedAt: one.created,
    DomainValidationOptions: [{ DomainName: one.domain, ValidationMethod: "DNS", ValidationStatus: one.status === "ISSUED" ? "SUCCESS" : "PENDING_VALIDATION", ResourceRecord: one.record }]
  });
  const certificateOf = (arn) => certificates.get(arn) ?? (() => {
    throw fault(400, "ResourceNotFoundException", `Could not find certificate ${arn}.`);
  })();

  const acm = {
    RequestCertificate: (body) => {
      const domain = required(body, "DomainName");
      if (body.ValidationMethod !== "DNS") throw fault(400, "ValidationException", "The validation method must be DNS for this stand-in.");
      if (body.IdempotencyToken && !/^\w{1,32}$/u.test(body.IdempotencyToken)) throw fault(400, "ValidationException", "IdempotencyToken must match \\w+ and be at most 32 characters.");
      const again = [...certificates.values()].find((one) => one.token && one.token === body.IdempotencyToken && one.domain === domain);
      if (again) return { CertificateArn: again.arn };
      const id = world.id("c").slice(2).padStart(8, "0");
      const one = {
        arn: `arn:aws:acm:${world.region}:${world.account}:certificate/${id}-0000-4000-8000-000000000000`, domain, status: "PENDING_VALIDATION", token: body.IdempotencyToken ?? null, created: at(),
        tags: Object.fromEntries((body.Tags ?? []).map((tag) => [tag.Key, tag.Value])), record: { Name: `_${id}.${domain}.`, Type: "CNAME", Value: `_${id}.acm-validations.aws.` }
      };
      certificates.set(one.arn, one);
      return { CertificateArn: one.arn };
    },
    ListCertificates: (body) => {
      const statuses = body.CertificateStatuses ?? null;
      return { CertificateSummaryList: [...certificates.values()].filter((one) => !statuses || statuses.includes(one.status)).map((one) => ({ CertificateArn: one.arn, DomainName: one.domain, Status: one.status })) };
    },
    DescribeCertificate: (body) => ({ Certificate: certificateView(certificateOf(required(body, "CertificateArn"))) }),
    ListTagsForCertificate: (body) => ({ Tags: Object.entries(certificateOf(required(body, "CertificateArn")).tags).map(([Key, Value]) => ({ Key, Value })) })
  };

  const logs = standInLogs(world, logGroups);

  // --- S3 ---------------------------------------------------------------------------------------------------------

  const s3Error = (status, code, message) => fault(status, code, message);
  const xml = (name, value) => `<?xml version="1.0" encoding="UTF-8"?>\n${xmlOf(name, value, ` xmlns="${S3_NAMESPACE}"`)}`;
  const md5 = (body) => createHash("md5").update(body).digest("base64");

  /**
   * One S3 request: `{ status, body, headers }`.
   * @param {{ method: string, bucket: string, key: string, query: URLSearchParams, headers: Headers, body: Buffer }} request
   */
  function s3({ method, bucket: name, key, query, headers, body }) {
    if (!name) {
      if (method !== "GET") throw s3Error(405, "MethodNotAllowed", "The specified method is not allowed against this resource.");
      const prefix = query.get("prefix") ?? "";
      const region = query.get("bucket-region");
      const found = [...buckets.values()].filter((one) => one.name.startsWith(prefix) && (!region || one.region === region));
      return { status: 200, body: xml("ListAllMyBucketsResult", { Owner: { ID: world.account }, Buckets: { Bucket: found.map((one) => ({ Name: one.name, CreationDate: one.created, BucketRegion: one.region })) }, Prefix: prefix }) };
    }
    const bucket = buckets.get(name);
    const sub = ["tagging", "publicAccessBlock", "lifecycle", "list-type"].find((one) => query.has(one)) ?? null;
    if (method === "PUT" && !key && !sub) {
      if (othersBuckets.has(name)) throw s3Error(409, "BucketAlreadyExists", "The requested bucket name is not available.");
      // In us-east-1 S3 answers a bucket the account owns made again with 200 OK, as a new one (its ACLs reset);
      // everywhere else BucketAlreadyOwnedByYou.
      if (bucket && world.region === "us-east-1") return { status: 200, body: "", headers: { location: `/${name}` } };
      if (bucket) throw s3Error(409, "BucketAlreadyOwnedByYou", "Your previous request to create the named bucket succeeded and you already own it.");
      if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(name)) throw s3Error(400, "InvalidBucketName", "The specified bucket is not valid.");
      const constraint = /<LocationConstraint>([^<]+)<\/LocationConstraint>/u.exec(body.toString("utf8"))?.[1] ?? "us-east-1";
      if (constraint !== world.region) throw s3Error(400, "IllegalLocationConstraintException", `The ${constraint} location constraint is incompatible for the region specific endpoint this request was sent to.`);
      buckets.set(name, { name, region: world.region, created: world.now().toISOString(), tags: null, blocked: false, objects: new Map() });
      return { status: 200, body: "", headers: { location: `/${name}` } };
    }
    if (!bucket) throw s3Error(404, "NoSuchBucket", "The specified bucket does not exist");
    if (sub === "tagging" || sub === "publicAccessBlock" || (sub === "lifecycle" && method === "PUT")) {
      if (method === "PUT") {
        if (headers.get("content-md5") !== md5(body)) throw s3Error(400, "InvalidDigest", "The Content-MD5 you specified was invalid.");
        const text = body.toString("utf8");
        if (sub === "tagging") bucket.tags = Object.fromEntries([...text.matchAll(/<Tag><Key>([^<]*)<\/Key><Value>([^<]*)<\/Value><\/Tag>/gu)].map(([, tag, value]) => [tag, value]));
        else if (sub === "lifecycle") bucket.lifecycle = text;
        else bucket.blocked = ["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"].every((flag) => text.includes(`<${flag}>true</${flag}>`));
        return { status: sub === "tagging" ? 204 : 200, body: "" };
      }
      if (sub === "tagging") {
        if (!bucket.tags) throw s3Error(404, "NoSuchTagSet", "The TagSet does not exist");
        return { status: 200, body: xml("Tagging", { TagSet: { Tag: Object.entries(bucket.tags).map(([Key, Value]) => ({ Key, Value })) } }) };
      }
    }
    // A bucket's lifecycle configuration is read back as it was written.
    if (sub === "lifecycle" && method === "GET") {
      if (!bucket.lifecycle) throw s3Error(404, "NoSuchLifecycleConfiguration", "The lifecycle configuration does not exist");
      return { status: 200, body: bucket.lifecycle };
    }
    // ListObjectsV2: at most max-keys (1000) a page, in key order, the next page from its continuation token.
    if (sub === "list-type" && method === "GET") {
      const all = [...bucket.objects.keys()].filter((one) => one.startsWith(query.get("prefix") ?? "")).sort();
      const from = query.has("continuation-token") ? Number(Buffer.from(query.get("continuation-token"), "base64").toString("utf8")) : 0;
      const shown = all.slice(from, from + Math.min(Number(query.get("max-keys") ?? 1000), 1000));
      const next = from + shown.length < all.length ? { NextContinuationToken: Buffer.from(String(from + shown.length)).toString("base64") } : {};
      const Contents = shown.map((Key) => ({ Key, Size: bucket.objects.get(Key).body.length }));
      return { status: 200, body: xml("ListBucketResult", { Name: name, KeyCount: shown.length, IsTruncated: "NextContinuationToken" in next, Contents, ...next }) };
    }
    if (method === "DELETE" && !key) {
      if (bucket.objects.size > 0) throw s3Error(409, "BucketNotEmpty", "The bucket you tried to delete is not empty");
      buckets.delete(name);
      return { status: 204, body: "" };
    }
    if (method === "DELETE") {
      bucket.objects.delete(key);
      return { status: 204, body: "" };
    }
    if (method === "PUT") {
      bucket.objects.set(key, { body: Buffer.from(body), type: headers.get("content-type") ?? "binary/octet-stream" });
      return { status: 200, body: "", headers: { etag: `"${createHash("md5").update(body).digest("hex")}"` } };
    }
    const object = bucket.objects.get(key);
    if (method === "HEAD") return object ? { status: 200, body: "", headers: { "content-length": String(object.body.length) } } : { status: 404, body: "" };
    if (method === "GET") {
      if (!object) throw s3Error(404, "NoSuchKey", "The specified key does not exist.");
      return { status: 200, body: object.body, headers: { "content-type": object.type } };
    }
    throw s3Error(405, "MethodNotAllowed", "The specified method is not allowed against this resource.");
  }

  /** Moves RDS on one step: creating, backing-up, then available; a change applied; a deletion done. A certificate of a domain whose records are in place is issued. */
  function advance() {
    for (const one of certificates.values()) if (one.status === "PENDING_VALIDATION" && validated.has(one.domain)) one.status = "ISSUED";
    for (const db of [...databases.values()]) {
      if (db.status === "creating") db.status = "backing-up";
      else if (db.status === "backing-up") Object.assign(db, { status: "available", endpoint: true });
      else if (db.status === "modifying") {
        if (db.pending?.DBInstanceClass) db.instanceClass = db.pending.DBInstanceClass;
        if (db.pending?.MultiAZ !== undefined) db.multiAz = db.pending.MultiAZ;
        Object.assign(db, { status: "available", pending: undefined });
      } else if (db.status === "deleting") databases.delete(db.id);
    }
  }

  return {
    rds,
    iam,
    secretsmanager,
    acm,
    logs,
    s3,
    advance,
    roleMay,
    readSecretKey,
    /** ListSecrets answers what it holds now (off), or what it held as the lag began (on), as AWS's may for minutes. */
    lagSecretList: (on) => {
      listedBefore = on ? [...secrets.values()].map(listEntry) : null;
    },
    roleExists: (arn) => [...roles.values()].some((one) => one.arn === arn),
    seenAt,
    /** Whether a role is seen by AWS's other services now (seenAt): IAM is eventually consistent. */
    roleSeen: (arn) => seenAt(arn, world.now().getTime()),
    objectExists: (bucket, key) => Boolean(buckets.get(bucket)?.objects.has(key)),
    specAt,
    certificateStatus: (arn) => certificates.get(arn)?.status ?? null,
    /** The owner put a domain's validation records in place: AWS issues its certificates at the next advance. */
    issue: (domain) => validated.add(domain),
    othersBuckets,
    view: () => ({
      databases: [...databases.values()], subnetGroups: [...subnetGroups.values()], roles: [...roles.values()], profiles: [...profiles.values()], users: [...users.values()],
      secrets: [...secrets.values()].map(({ versions, ...one }) => ({ ...one, versions: versions.length })), certificates: [...certificates.values()],
      logGroups: [...logGroups.values()], buckets: [...buckets.values()].map(({ objects, ...one }) => ({ ...one, keys: [...objects.keys()] }))
    })
  };
}

export { createStandInData };
