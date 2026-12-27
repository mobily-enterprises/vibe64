// The parts a deployment's services and resources share at AWS, made once, found again by name and tags, each step
// idempotent so a Deploy cut short makes the rest next time:
//
//   - its network: a VPC of its own (VPC_CIDR) with DNS names, an internet gateway, two subnets in two zones with a
//     route out through the gateway, and VPC endpoints for S3 (a gateway endpoint, free) and ECR (its API and its image
//     registry), so images and files travel inside AWS. There is no NAT gateway: a service reaches the internet through
//     a public address of its own, and its security group lets nothing in but its load balancer and the services that
//     reach it;
//   - two security groups: the endpoints' (HTTPS from the VPC) and the load balancer's (HTTP and HTTPS from anywhere);
//   - its private names (a Cloud Map private DNS namespace), its ECS cluster and its log group (30 days);
//   - the build's role under /vibe64/ (read its releases, push its images). Each service has a role of its own under
//     /vibe64/<short>/, made as it is given what it runs (serviceRole): its tasks' execution role (pull this
//     deployment's images, write its logs) or its machines' (the same, register in its private names, say a machine is
//     ready, read its own spec), with their instance profile; each reads only the secrets its service runs
//     (allowSecrets, a pattern of each one's name), never another service's, at most SECRET_READS_MOST Production
//     secrets. A role or instance profile is used only once AWS's other services see it (IAM_SETTLE_MS after it was
//     made); one no service has any more is deleted once a Deploy is live (services.js narrowSecretReads, dropRole);
//   - its releases bucket and its image build (CodeBuild), which builds each service's upload with the Containerfile it
//     carries (image.js) and pushes it to the deployment's ECR. The build holds no credential of Vibe64's: its role is
//     the account's own. Each upload under releases/ is kept RELEASES_KEPT_DAYS, as on Google Cloud (a release AWS no
//     longer holds is built again from a new Deploy, build.js); the specs/ machines read as they start are not expired
//     by age (services.js prunes those no kept revision names).
//
// A part found under its name that isn't tagged as this deployment's is refused, never changed.
import { createHash } from "node:crypto";

import { AwsError } from "./client.js";
import { SUBNETS, VPC_CIDR, adapterError, keyValueTags, lowerTags, tagSpecification, tagsOf } from "./context.js";
import { asList, escapeText } from "./xml.js";

const LOG_RETENTION_DAYS = 30;
// How long the releases bucket keeps each upload under releases/ (the person's answer, 27 Dec 2026), as Google Cloud's
// build bucket keeps each release's source.
const RELEASES_KEPT_DAYS = 90;
const RELEASES_LIFECYCLE = `<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ID>vibe64-releases</ID>`
  + `<Filter><Prefix>releases/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>${RELEASES_KEPT_DAYS}</Days></Expiration></Rule></LifecycleConfiguration>`;
const ROLE_PATH = "/vibe64/";
const SECRETS_POLICY = "vibe64-secrets";
// IAM is eventually consistent: ECS refuses a role, and EC2 an instance profile, made seconds before. A service's new
// role or instance profile is used only this long after it was made, its step tried again until then.
const IAM_SETTLE_MS = 15_000;
// IAM holds at most 10,240 characters of a role's inline policies together, white space not counted. A service's role
// holds its own (base.rights and its spec's read, at most OWN_POLICY_MOST) and its secrets' read, a pattern each
// (readOf): its own secret settings, up to LINKS_MOST resources' and its Production secrets, a pattern at most READ_MOST
// characters (a 64-character name). So a service reads at most SECRET_READS_MOST Production secrets, those it runs and
// those a refresh gives it until the Deploy is live, which a Deploy checks before it changes anything (deploySecrets.js).
const ROLE_POLICIES_MOST = 10_240;
const OWN_POLICY_MOST = 1_500;
const LINKS_MOST = 10;
/** The read of a secret by its ARN: a pattern of its name, in any region and account, with any 6-character suffix. @param {string} arn */
const readOf = (arn) => `arn:aws:secretsmanager:*:*:secret:${String(arn).split(":secret:")[1].slice(0, -7)}-??????`;
/** The policy reading these secrets' patterns. @param {string[]} reads */
const secretsPolicy = (reads) => JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: reads }] });
const READ_MOST = `${JSON.stringify(readOf(`arn:aws:secretsmanager:region:000000000000:secret:vibe64/dep_${"a".repeat(16)}/services/${"A".repeat(64)}-abcdef`))},`.length;
const SECRET_READS_MOST = Math.floor((ROLE_POLICIES_MOST - OWN_POLICY_MOST - secretsPolicy([]).length) / READ_MOST) - 1 - LINKS_MOST;
const BUILD_IMAGE = "aws/codebuild/amazonlinux-x86_64-standard:5.0";
// The build: the release's folder (its upload, release.tar.gz) unpacked, its Containerfile built and pushed as the
// image the build is given.
const BUILDSPEC = [
  "version: 0.2",
  "phases:",
  "  pre_build:",
  "    commands:",
  "      - aws ecr get-login-password --region \"$AWS_REGION\" | docker login --username AWS --password-stdin \"${IMAGE_URI%%/*}\"",
  "      - mkdir -p /tmp/release && tar -xzf release.tar.gz -C /tmp/release",
  "  build:",
  "    commands:",
  "      - cd /tmp/release && docker build --file vibe64-app/Containerfile --tag \"$IMAGE_URI\" .",
  "      - docker push \"$IMAGE_URI\"",
  ""
].join("\n");
const S3_NAMESPACE = "http://s3.amazonaws.com/doc/2006-03-01/";

const ec2Tag = (key, value) => ({ Name: `tag:${key}`, Value: [value] });

/** The answer, or `fallback` when AWS refused it with one of these codes (a thing already there or already gone). */
async function unless(codes, call, fallback = null) {
  try {
    return await call();
  } catch (error) {
    if (error instanceof AwsError && codes.includes(error.code)) return fallback;
    throw error;
  }
}

/**
 * A call naming a role IAM made moments ago, which AWS's other services may not see yet (IAM is eventually
 * consistent): their refusal to assume it is tried again at the next step.
 */
async function freshRole(call) {
  try {
    return await call();
  } catch (error) {
    if (error instanceof AwsError && error.code === "InvalidInputException" && /AssumeRole/u.test(error.message)) {
      throw adapterError("aws_role_propagating", "Waiting for AWS to see the deployment's new roles.", true);
    }
    throw error;
  }
}

/** The refusal of a thing found under this deployment's name that isn't its own. */
function notOurs(what, name) {
  return adapterError("aws_not_ours", `${what} ${name} is in this AWS account but isn't tagged as this deployment's, so Vibe64 leaves it alone. Remove or rename it at AWS, then deploy to production again.`);
}

/** A trust policy for an AWS service. @param {string} service */
function trustOf(service) {
  return JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: service }, Action: "sts:AssumeRole" }] });
}

/**
 * An IAM role under `path` with its one inline policy, made once, tagged as `item`: its name, ARN, when it was made
 * (`created`, IAM's CreateDate) and its policy's length (`own`).
 */
async function ensureRole(ctx, part, service, statements, item = `base.${part}`, path = ROLE_PATH) {
  const name = ctx.nameOf(part, 64);
  let role = (await unless(["NoSuchEntity"], () => ctx.client.query("iam", "GetRole", { RoleName: name })))?.Role;
  if (role && !ctx.isOwn(asList(role.Tags?.member))) throw notOurs("The IAM role", name);
  if (!role) {
    role = (await ctx.client.query("iam", "CreateRole", {
      RoleName: name, Path: path, AssumeRolePolicyDocument: trustOf(service), "Tags.member": keyValueTags(ctx.tagsFor(item))
    })).Role;
  }
  const document = JSON.stringify({ Version: "2012-10-17", Statement: statements });
  await ctx.client.query("iam", "PutRolePolicy", { RoleName: name, PolicyName: "vibe64", PolicyDocument: document });
  return { name, arn: role.Arn, created: role.CreateDate, own: document.length };
}

/**
 * The deployment's security group of this name in its VPC, made once, with these ingress rules added; its id.
 * @param {any} ctx @param {string} vpcId @param {string} part @param {string} description @param {any[]} permissions
 */
async function ensureSecurityGroup(ctx, vpcId, part, description, permissions = []) {
  const name = ctx.nameOf(part, 255);
  const found = asList((await ctx.client.query("ec2", "DescribeSecurityGroups", {
    Filter: [{ Name: "vpc-id", Value: [vpcId] }, { Name: "group-name", Value: [name] }]
  })).securityGroupInfo?.item)[0];
  const groupId = found?.groupId ?? (await ctx.client.query("ec2", "CreateSecurityGroup", {
    GroupName: name, GroupDescription: description, VpcId: vpcId, TagSpecification: tagSpecification("security-group", ctx.tagsFor(`base.${part}`))
  })).groupId;
  for (const permission of permissions) {
    await unless(["InvalidPermission.Duplicate"], () => ctx.client.query("ec2", "AuthorizeSecurityGroupIngress", { GroupId: groupId, IpPermissions: [permission] }));
  }
  return groupId;
}

/** The deployment's network: its VPC, gateway, subnets, routes, endpoints and the two shared security groups. */
async function ensureNetwork(ctx) {
  const { client, region } = ctx;
  const { id } = ctx.own();
  const mine = (part) => [ec2Tag("vibe64-deployment", id), ec2Tag("vibe64-item", `base.${part}`)];
  let vpcId = asList((await client.query("ec2", "DescribeVpcs", { Filter: mine("network") })).vpcSet?.item)[0]?.vpcId;
  if (!vpcId) {
    vpcId = (await client.query("ec2", "CreateVpc", { CidrBlock: VPC_CIDR, TagSpecification: tagSpecification("vpc", ctx.tagsFor("base.network")) })).vpc.vpcId;
  }
  // Interface endpoints and private names answer only in a VPC with DNS host names (one attribute a request).
  await client.query("ec2", "ModifyVpcAttribute", { VpcId: vpcId, "EnableDnsHostnames.Value": true });

  let gateway = asList((await client.query("ec2", "DescribeInternetGateways", { Filter: mine("gateway") })).internetGatewaySet?.item)[0];
  if (!gateway) {
    gateway = (await client.query("ec2", "CreateInternetGateway", { TagSpecification: tagSpecification("internet-gateway", ctx.tagsFor("base.gateway")) })).internetGateway;
  }
  if (!asList(gateway.attachmentSet?.item).some((one) => one.vpcId === vpcId)) {
    await unless(["Resource.AlreadyAssociated"], () => client.query("ec2", "AttachInternetGateway", { InternetGatewayId: gateway.internetGatewayId, VpcId: vpcId }));
  }

  const zones = asList((await client.query("ec2", "DescribeAvailabilityZones", {
    Filter: [{ Name: "zone-type", Value: ["availability-zone"] }, { Name: "state", Value: ["available"] }]
  })).availabilityZoneInfo?.item).map((zone) => zone.zoneName).sort();
  if (zones.length < 2) throw adapterError("aws_zones_unavailable", `${region} has fewer than two availability zones open to this account; deploy in another region.`);
  const existing = asList((await client.query("ec2", "DescribeSubnets", { Filter: [{ Name: "vpc-id", Value: [vpcId] }] })).subnetSet?.item);
  const subnets = [];
  for (const [index, { part, cidr }] of SUBNETS.entries()) {
    const found = existing.find((one) => one.cidrBlock === cidr);
    subnets.push(found?.subnetId ?? (await client.query("ec2", "CreateSubnet", {
      VpcId: vpcId, CidrBlock: cidr, AvailabilityZone: zones[index], TagSpecification: tagSpecification("subnet", ctx.tagsFor(`base.${part}`))
    })).subnet.subnetId);
  }

  let routes = asList((await client.query("ec2", "DescribeRouteTables", { Filter: mine("routes") })).routeTableSet?.item)[0];
  if (!routes) {
    routes = (await client.query("ec2", "CreateRouteTable", { VpcId: vpcId, TagSpecification: tagSpecification("route-table", ctx.tagsFor("base.routes")) })).routeTable;
  }
  if (!asList(routes.routeSet?.item).some((route) => route.destinationCidrBlock === "0.0.0.0/0")) {
    await unless(["RouteAlreadyExists"], () => client.query("ec2", "CreateRoute", { RouteTableId: routes.routeTableId, DestinationCidrBlock: "0.0.0.0/0", GatewayId: gateway.internetGatewayId }));
  }
  const associated = new Set(asList(routes.associationSet?.item).map((one) => one.subnetId));
  for (const subnetId of subnets.filter((one) => !associated.has(one))) {
    await unless(["Resource.AlreadyAssociated"], () => client.query("ec2", "AssociateRouteTable", { RouteTableId: routes.routeTableId, SubnetId: subnetId }));
  }

  const endpointsGroup = await ensureSecurityGroup(ctx, vpcId, "endpoints", "Vibe64: the VPC endpoints, reached over HTTPS from the VPC",
    [{ IpProtocol: "tcp", FromPort: 443, ToPort: 443, IpRanges: [{ CidrIp: VPC_CIDR }] }]);
  const balancerGroup = await ensureSecurityGroup(ctx, vpcId, "balancer", "Vibe64: the load balancer, reached over HTTP and HTTPS",
    [80, 443].map((port) => ({ IpProtocol: "tcp", FromPort: port, ToPort: port, IpRanges: [{ CidrIp: "0.0.0.0/0" }] })));

  const endpoints = asList((await client.query("ec2", "DescribeVpcEndpoints", { Filter: [{ Name: "vpc-id", Value: [vpcId] }] })).vpcEndpointSet?.item)
    .filter((one) => !["deleting", "deleted"].includes(String(one.state).toLowerCase()));
  const wanted = [
    { ServiceName: `com.amazonaws.${region}.s3`, VpcEndpointType: "Gateway", RouteTableId: [routes.routeTableId] },
    { ServiceName: `com.amazonaws.${region}.ecr.api`, VpcEndpointType: "Interface", SubnetId: subnets, SecurityGroupId: [endpointsGroup], PrivateDnsEnabled: true },
    { ServiceName: `com.amazonaws.${region}.ecr.dkr`, VpcEndpointType: "Interface", SubnetId: subnets, SecurityGroupId: [endpointsGroup], PrivateDnsEnabled: true }
  ];
  for (const endpoint of wanted.filter((one) => !endpoints.some((made) => made.serviceName === one.ServiceName))) {
    await client.query("ec2", "CreateVpcEndpoint", { VpcId: vpcId, ...endpoint, TagSpecification: tagSpecification("vpc-endpoint", ctx.tagsFor("base.endpoints")) });
  }
  return { vpcId, subnets, balancerGroup };
}

/**
 * The deployment's private DNS namespace, made once and waited for: its id, name and the Route 53 hosted zone its
 * records are in. One of its name that isn't tagged as the deployment's (made by hand, perhaps for another VPC, where
 * the private names would never answer) is refused.
 */
async function ensureNamespace(ctx, vpcId) {
  const name = `${ctx.nameOf("names")}.internal`;
  // Cloud Map answers 100 namespaces a page: one past the first is the deployment's still, never one to make again.
  let found;
  let token;
  do {
    const page = await ctx.client.json("servicediscovery", "ListNamespaces", {
      Filters: [{ Name: "TYPE", Values: ["DNS_PRIVATE"], Condition: "EQ" }], MaxResults: 100, ...(token ? { NextToken: token } : {})
    });
    found = asList(page.Namespaces).find((one) => one.Name === name);
    token = page.NextToken || undefined;
  } while (!found && token);
  if (found) {
    if (!ctx.isOwn((await ctx.client.json("servicediscovery", "ListTagsForResource", { ResourceARN: found.Arn })).Tags)) throw notOurs("The Cloud Map namespace", name);
    return { id: found.Id, name, hostedZone: found.Properties?.DnsProperties?.HostedZoneId };
  }
  // A step asked again while the first is still making the namespace: AWS answers the repeated CreatorRequestId with
  // DuplicateRequest (not the first operation's id), which is the first still under way, not a failure.
  const started = await unless(["DuplicateRequest"], () => ctx.client.json("servicediscovery", "CreatePrivateDnsNamespace", {
    Name: name, Vpc: vpcId, CreatorRequestId: `${ctx.own().id}-names`, Description: "Vibe64: the deployment's private names", Tags: keyValueTags(ctx.tagsFor("base.names"))
  }));
  if (!started) throw adapterError("aws_names_pending", "AWS is still making the deployment's private names.", true);
  const { OperationId } = started;
  const { Operation } = await ctx.client.json("servicediscovery", "GetOperation", { OperationId });
  if (Operation.Status === "SUCCESS") {
    const { Namespace } = await ctx.client.json("servicediscovery", "GetNamespace", { Id: Operation.Targets.NAMESPACE });
    return { id: Namespace.Id, name, hostedZone: Namespace.Properties?.DnsProperties?.HostedZoneId };
  }
  if (Operation.Status === "FAIL") throw adapterError("aws_names_failed", `AWS could not make the deployment's private names: ${Operation.ErrorMessage ?? Operation.ErrorCode}`);
  throw adapterError("aws_names_pending", "AWS is still making the deployment's private names.", true);
}

/** An S3 request body's Content-MD5, which S3 asks of a bucket's settings. @param {string} body */
function md5Of(body) {
  return createHash("md5").update(body).digest("base64");
}

/** A bucket's tags as a plain object, or null when it has none. */
async function bucketTags(client, bucket) {
  const answer = await unless(["NoSuchTagSet"], () => client.s3("GET", bucket, "", { query: { tagging: "" } }));
  return answer ? tagsOf(asList(answer.xml?.TagSet?.Tag)) : null;
}

/**
 * A private bucket of this deployment in the region, made or found: tagged, every public access blocked. One under the
 * name that is someone else's, or this account's but not this deployment's, is refused. Its tags are read before it is
 * made: in us-east-1 S3 answers a make of a bucket the account owns with 200 OK, as it answers a new one, so only the
 * read tells this account's own bucket of the name apart (elsewhere S3 answers BucketAlreadyOwnedByYou). A bucket
 * another account holds, or one in another region, answers that read with a refusal, and its make says which.
 */
async function ensureBucket(ctx, name, tags) {
  const { client, region } = ctx;
  const found = await unless(["NoSuchBucket", "AccessDenied", "PermanentRedirect"], async () => ({ tags: await bucketTags(client, name) }));
  if (found && !ctx.isOwn(found.tags)) throw notOurs("The S3 bucket", name);
  try {
    await client.s3("PUT", name, "", {
      body: region === "us-east-1" ? undefined : `<CreateBucketConfiguration xmlns="${S3_NAMESPACE}"><LocationConstraint>${region}</LocationConstraint></CreateBucketConfiguration>`
    });
  } catch (error) {
    if (error?.code === "BucketAlreadyExists") throw adapterError("aws_name_taken", `The S3 bucket name ${name} is another AWS account's, so Vibe64 can't make it.`);
    if (error?.code !== "BucketAlreadyOwnedByYou") throw error;
    if (!ctx.isOwn(await bucketTags(client, name))) throw notOurs("The S3 bucket", name);
  }
  // Tagged before its access block (S3 blocks a new bucket's public access already), so only a Deploy cut short between
  // the make and the tag leaves a bucket it can't tell from another's.
  const tagging = `<Tagging xmlns="${S3_NAMESPACE}"><TagSet>${Object.entries(tags)
    .map(([key, value]) => `<Tag><Key>${escapeText(key)}</Key><Value>${escapeText(value)}</Value></Tag>`).join("")}</TagSet></Tagging>`;
  await client.s3("PUT", name, "", { query: { tagging: "" }, body: tagging, md5: md5Of(tagging) });
  const block = `<PublicAccessBlockConfiguration xmlns="${S3_NAMESPACE}"><BlockPublicAcls>true</BlockPublicAcls>`
    + "<IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>";
  await client.s3("PUT", name, "", { query: { publicAccessBlock: "" }, body: block, md5: md5Of(block) });
}

/**
 * The shared parts, made or found: `{ vpcId, subnets, balancerGroup, namespace, cluster, logGroup, bucket, project,
 * repositoryPrefix, rights }`, `rights` what a service's own role may do besides reading its secrets. Kept once complete.
 * @param {ReturnType<typeof import("./context.js").createContext>} ctx
 */
async function ensureBase(ctx) {
  if (ctx.cache.base) return ctx.cache.base;
  const { client, region } = ctx;
  const { app, environment } = ctx.own();
  const network = await ensureNetwork(ctx);
  const namespace = await ensureNamespace(ctx, network.vpcId);

  const clusterName = ctx.nameOf("cluster", 255);
  const known = asList((await client.json("ecs", "DescribeClusters", { clusters: [clusterName], include: ["TAGS"] })).clusters).find((one) => one.status !== "INACTIVE");
  if (known && !ctx.isOwn(known.tags)) throw notOurs("The ECS cluster", clusterName);
  const cluster = known?.clusterArn ?? (await client.json("ecs", "CreateCluster", {
    clusterName, tags: lowerTags(ctx.tagsFor("base.cluster")), settings: [{ name: "containerInsights", value: "disabled" }]
  })).cluster.clusterArn;

  const logGroup = `/vibe64/${app}/${environment}/${ctx.short}`;
  const made = await unless(["ResourceAlreadyExistsException"], async () => {
    await client.json("logs", "CreateLogGroup", { logGroupName: logGroup, tags: ctx.tagsFor("base.logs") });
    return true;
  });
  if (!made) {
    const found = asList((await client.json("logs", "DescribeLogGroups", { logGroupNamePrefix: logGroup })).logGroups).find((one) => one.logGroupName === logGroup);
    const tags = found ? (await client.json("logs", "ListTagsForResource", { resourceArn: found.logGroupArn })).tags : null;
    if (!ctx.isOwn(tags)) throw notOurs("The log group", logGroup);
  }
  await client.json("logs", "PutRetentionPolicy", { logGroupName: logGroup, retentionInDays: LOG_RETENTION_DAYS });

  const bucket = ctx.nameOf("releases");
  const repositoryPrefix = ctx.nameOf("images", 200);
  const repositories = `arn:aws:ecr:${region}:*:repository/${repositoryPrefix}/*`;
  const logs = `arn:aws:logs:${region}:*:log-group:${logGroup}:*`;
  const pull = [
    { Effect: "Allow", Action: "ecr:GetAuthorizationToken", Resource: "*" },
    { Effect: "Allow", Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"], Resource: repositories },
    { Effect: "Allow", Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: logs }
  ];
  const build = await ensureRole(ctx, "build", "codebuild.amazonaws.com", [
    { Effect: "Allow", Action: ["s3:GetObject", "s3:GetObjectVersion", "s3:ListBucket", "s3:GetBucketLocation"], Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`] },
    { Effect: "Allow", Action: "ecr:GetAuthorizationToken", Resource: "*" },
    {
      Effect: "Allow",
      Action: ["ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage"],
      Resource: repositories
    },
    { Effect: "Allow", Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: logs }
  ]);
  // What a service's own role may do besides reading its secrets (serviceRole): its tasks', or its machines'.
  const rights = {
    execution: pull,
    machine: [
      ...pull,
      // Cloud Map changes the private names' records as the machine (its RegisterInstance asks these of the caller):
      // those of the names' own hosted zone alone, as an app on the machine's network reaches its credentials. Its entry
      // in the names (servicediscovery's) is the service's own (serviceRole).
      { Effect: "Allow", Action: "route53:ChangeResourceRecordSets", Resource: `arn:aws:route53:::hostedzone/${namespace.hostedZone}` },
      { Effect: "Allow", Action: ["route53:GetHealthCheck", "route53:CreateHealthCheck", "route53:UpdateHealthCheck", "route53:DeleteHealthCheck", "ec2:DescribeInstances"], Resource: "*" },
      { Effect: "Allow", Action: "autoscaling:CompleteLifecycleAction", Resource: `arn:aws:autoscaling:${region}:*:autoScalingGroup:*:autoScalingGroupName/${ctx.nameOf("")}*` }
    ]
  };

  await ensureBucket(ctx, bucket, ctx.tagsFor("base.releases"));
  await client.s3("PUT", bucket, "", { query: { lifecycle: "" }, body: RELEASES_LIFECYCLE, md5: md5Of(RELEASES_LIFECYCLE) });
  const project = ctx.nameOf("image", 150);
  const projects = asList((await client.json("codebuild", "BatchGetProjects", { names: [project] })).projects);
  if (projects.length > 0 && !ctx.isOwn(projects[0].tags)) throw notOurs("The CodeBuild project", project);
  if (projects.length === 0) {
    await freshRole(() => client.json("codebuild", "CreateProject", {
      name: project,
      description: "Vibe64: builds each service's image from its release",
      source: { type: "S3", location: `${bucket}/releases/`, buildspec: BUILDSPEC },
      artifacts: { type: "NO_ARTIFACTS" },
      environment: { type: "LINUX_CONTAINER", image: BUILD_IMAGE, computeType: "BUILD_GENERAL1_MEDIUM", privilegedMode: true },
      serviceRole: build.arn,
      timeoutInMinutes: 60,
      logsConfig: { cloudWatchLogs: { status: "ENABLED", groupName: logGroup, streamName: "build" } },
      tags: lowerTags(ctx.tagsFor("base.build"))
    }));
  }
  ctx.cache.base = { ...network, namespace, cluster, logGroup, bucket, project, repositoryPrefix, rights };
  return ctx.cache.base;
}

/** The part of a service's own role's name (serviceRole): its tasks' execution role, or its machines'. */
const rolePart = (item, machine) => `${machine ? "machine" : "execution"}-${item}`;
/** The name of a service's own role. */
const serviceRoleName = (ctx, item, machine) => ctx.nameOf(rolePart(item, machine), 64);
/** The path of the deployment's services' own roles and instance profiles, which lists them alone. */
const servicePath = (ctx) => `${ROLE_PATH}${ctx.short}/`;
/** Whether IAM made a thing (its CreateDate) too recently for AWS's other services to see it. @param {any} ctx @param {unknown} created */
const settling = (ctx, created) => {
  const made = Date.parse(String(created ?? ""));
  return Number.isFinite(made) && ctx.now() - made < IAM_SETTLE_MS;
};

/**
 * A service's own role, made once under the deployment's path, as its tasks' execution role or, on whole machines, its
 * machines' role with their instance profile (`base.rights`, and a machine's own spec to read), reading the secrets of
 * `arns` besides those it reads already: what the service runs now stays readable until the Deploy is live
 * (services.js narrowSecretReads). `{ arn, profile }`, the instance profile's ARN for machines. A role or instance
 * profile IAM made, or a role it added to the profile, less than IAM_SETTLE_MS ago is `aws_role_propagating`, to be
 * tried again, so nothing starts with one AWS's other services don't see yet. A machine's role adds and takes away its
 * machines in the service's own entry of the private names (`namesService`, its Cloud Map service's id) alone.
 * @param {any} ctx @param {any} base ensureBase's @param {string} item @param {boolean} machine @param {string[]} arns
 * @param {string} [namesService]
 */
async function serviceRole(ctx, base, item, machine, arns, namesService) {
  const statements = machine
    ? [
      ...base.rights.machine,
      { Effect: "Allow", Action: ["servicediscovery:RegisterInstance", "servicediscovery:DeregisterInstance"], Resource: `arn:aws:servicediscovery:${ctx.region}:*:service/${namesService}` },
      { Effect: "Allow", Action: "s3:GetObject", Resource: `arn:aws:s3:::${base.bucket}/specs/${item}/*` }
    ]
    : base.rights.execution;
  const role = await ensureRole(ctx, rolePart(item, machine), machine ? "ec2.amazonaws.com" : "ecs-tasks.amazonaws.com", statements, `service.${item}`, servicePath(ctx));
  await allowSecrets(ctx, role.name, arns, { room: ROLE_POLICIES_MOST - role.own });
  let profile = null;
  let added = false;
  if (machine) {
    const { client } = ctx;
    profile = (await unless(["NoSuchEntity"], () => client.query("iam", "GetInstanceProfile", { InstanceProfileName: role.name })))?.InstanceProfile
      ?? (await client.query("iam", "CreateInstanceProfile", { InstanceProfileName: role.name, Path: servicePath(ctx), "Tags.member": keyValueTags(ctx.tagsFor(`service.${item}`)) })).InstanceProfile;
    if (!asList(profile.Roles?.member).some((one) => one.RoleName === role.name)) {
      await client.query("iam", "AddRoleToInstanceProfile", { InstanceProfileName: role.name, RoleName: role.name });
      added = true;
    }
  }
  if (added || settling(ctx, role.created) || settling(ctx, profile?.CreateDate)) {
    throw adapterError("aws_role_propagating", `Waiting for AWS to see ${item}'s new ${machine ? "machine role" : "role"}.`, true);
  }
  return { arn: role.arn, profile: profile?.Arn ?? null };
}

/**
 * What a role may read of Secrets Manager: the secrets of these ARNs, each by a pattern of its name (readOf), never a
 * wildcard over others; added to those it reads, or (`only`) in their place, none leaving it no read at all. A role
 * that isn't there reads nothing already. A read past the `room` its own policy leaves is `aws_secret_reads_too_many`,
 * nothing written.
 * @param {any} ctx @param {string} role @param {string[]} arns @param {{ only?: boolean, room?: number }} [options]
 */
async function allowSecrets(ctx, role, arns, { only = false, room = ROLE_POLICIES_MOST - OWN_POLICY_MOST } = {}) {
  const kept = await unless(["NoSuchEntity"], () => ctx.client.query("iam", "GetRolePolicy", { RoleName: role, PolicyName: SECRETS_POLICY }));
  const before = kept ? asList(JSON.parse(decodeURIComponent(kept.PolicyDocument)).Statement[0].Resource) : [];
  const reads = [...new Set([...(only ? [] : before), ...arns.map(readOf)])].sort();
  if (reads.length === before.length && reads.every((read) => before.includes(read))) return;
  if (reads.length === 0) {
    await unless(["NoSuchEntity"], () => ctx.client.query("iam", "DeleteRolePolicy", { RoleName: role, PolicyName: SECRETS_POLICY }));
    return;
  }
  const document = secretsPolicy(reads);
  if (document.length > room) {
    throw adapterError("aws_secret_reads_too_many", `AWS reads at most ${SECRET_READS_MOST} Production secrets per service: ${role} would read ${reads.length} secrets, `
      + "more than its role's policies hold. Give the service fewer Production secrets, then deploy to production.");
  }
  // A service that runs on a shared role from before each had its own has none of its own: there is nothing to narrow.
  await unless(["NoSuchEntity"], () => ctx.client.query("iam", "PutRolePolicy", { RoleName: role, PolicyName: SECRETS_POLICY, PolicyDocument: document }));
}

/** Deletes a role of the deployment and all it holds: its instance profile of its name (`profile`), its inline policies. */
async function dropRole(ctx, name, { profile = false } = {}) {
  const { client } = ctx;
  if (profile) {
    await unless(["NoSuchEntity"], () => client.query("iam", "RemoveRoleFromInstanceProfile", { InstanceProfileName: name, RoleName: name }));
    await unless(["NoSuchEntity"], () => client.query("iam", "DeleteInstanceProfile", { InstanceProfileName: name }));
  }
  const policies = await unless(["NoSuchEntity"], () => client.query("iam", "ListRolePolicies", { RoleName: name }));
  if (!policies) return;
  for (const policy of asList(policies.PolicyNames?.member)) {
    await unless(["NoSuchEntity"], () => client.query("iam", "DeleteRolePolicy", { RoleName: name, PolicyName: policy }));
  }
  await unless(["NoSuchEntity"], () => client.query("iam", "DeleteRole", { RoleName: name }));
}

export {
  BUILDSPEC, RELEASES_KEPT_DAYS, SECRET_READS_MOST, allowSecrets, bucketTags, dropRole, ensureBase, ensureBucket, ensureSecurityGroup, md5Of, notOurs, servicePath, serviceRole,
  serviceRoleName, unless
};
