import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { PREVIEW_APPLICATION_IDENTITY_LIMIT, PREVIEW_IDENTITY_SELECTOR_TYPES } from "@local/vibe64-core/server/previewAuth";
import { RUNTIME_CONFIG_SCOPES } from "@local/vibe64-core/server/runtimeConfig";
import { CONNECTED_PACKAGE_TYPE_VALUES } from "@local/vibe64-genesis/shared/connectedPackageTypes";
import { STACK_SERVICE_KINDS } from "./stackServices.js";
const createProjectSchema = createSchema.createFactory();
const maxItems = ({ value, parameterValue, throwParamError }) => {
  if (Array.isArray(value) && value.length > parameterValue) {
    throwParamError("MAX_ITEMS", `Choose up to ${parameterValue} entries.`);
  }
};
maxItems.toJsonSchema = ({ parameterValue }) => ({ maxItems: parameterValue });
createProjectSchema.addValidator("maxItems", maxItems);

function inputSchema(fields) {
  return deepFreeze({
    schema: createProjectSchema(Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, { required: false, ...field }]))),
    mode: "create"
  });
}

const projectRemoteInputValidator = inputSchema({
  action: { type: "string", enum: ["status", "fetch", "pull", "push", "configure", "switch", "create", "init"] },
  branch: { type: "string", maxLength: 255 },
  background: { type: "boolean" },
  merge: { type: "boolean" },
  review: { type: "object", additionalProperties: true },
  settings: { type: "object", additionalProperties: true }
});
const projectsReadInputValidator = inputSchema({});
const projectRepositoryBranchesInputValidator = inputSchema({
  name: { type: "string", minLength: 1, maxLength: 4096, noTrim: true },
  search: { type: "string", minLength: 1, maxLength: 255, noTrim: true },
  offset: { type: "integer", min: 0 },
  limit: { type: "integer", min: 1, max: 10 }
});
const repositoryBranchName = { type: "string", minLength: 1, maxLength: 255, noTrim: true };
const projectRepositoryBranchesOverviewInputValidator = inputSchema({
  base: repositoryBranchName,
  search: { type: "string", minLength: 1, maxLength: 255, noTrim: true },
  offset: { type: "integer", min: 0 },
  limit: { type: "integer", min: 1, max: 20 }
});
const projectRepositoryBranchCompareInputValidator = inputSchema({
  branch: { ...repositoryBranchName, required: true },
  base: repositoryBranchName
});
const projectOnboardingInputValidator = inputSchema({
  sessionId: { type: "string", noTrim: false, minLength: 1, required: true },
  purpose: { type: "string", noTrim: false, maxLength: 24000 },
  templateOffset: { type: "integer", min: 0 },
  templateId: { type: "string", noTrim: false, minLength: 1, maxLength: 4096 }
});
const projectTemplateInputValidator = inputSchema({
  sessionId: { type: "string", noTrim: false, minLength: 1, required: true },
  templateId: { type: "string", noTrim: false, minLength: 1, maxLength: 4096, required: true }
});
const previewApplicationIdentitiesReadInputValidator = inputSchema({
  sessionId: {
    type: "string",
    noTrim: false
  }
});
const projectStackServicesReadInputValidator = inputSchema({
  sessionId: { type: "string", noTrim: false, minLength: 1, maxLength: 255, required: true }
});
const projectStackServiceAddInputValidator = inputSchema({
  sessionId: { type: "string", noTrim: false, minLength: 1, maxLength: 255, required: true },
  kind: { type: "string", enum: [...STACK_SERVICE_KINDS, "service"], required: true },
  // Another App Service: its name and the service that reaches it, checked against the Deployment.
  serviceId: { type: "string", noTrim: false, maxLength: 64 },
  reachedBy: { type: "string", noTrim: false, maxLength: 64 }
});
const projectSettingsReadInputValidator = inputSchema({
  sessionId: {
    type: "string",
    noTrim: false
  }
});

const projectConnectedProjectsInputValidator = inputSchema({
  sessionId: { type: "string", noTrim: false },
  revision: { type: "string", required: true, maxLength: 64 },
  repositories: {
    type: "array",
    required: true,
    maxItems: 64,
    items: createSchema({
      name: { type: "string", required: true, minLength: 1, maxLength: 100 },
      repository: { type: "string", required: true, minLength: 1, maxLength: 512 },
      relationship: { type: "string", required: true, enum: ["dependency", "composition"] },
      type: { type: "string", required: false, enum: [...CONNECTED_PACKAGE_TYPE_VALUES] },
      script: { type: "string", required: false, noTrim: true, minLength: 1, maxLength: 1024 }
    })
  }
});

const projectEngineeringSettingsReadInputValidator = inputSchema({
  sessionId: {
    type: "string",
    noTrim: false
  }
});

const projectEngineeringProfileInputValidator = inputSchema({
  profile: {
    type: "string",
    noTrim: false,
    required: true
  },
  sessionId: {
    type: "string",
    noTrim: false
  }
});

const projectCollaborationInputValidator = inputSchema({
  requirements: {
    noTrim: false,
    required: true,
    type: "string"
  },
  experience: {
    noTrim: false,
    required: true,
    type: "string"
  },
  explanationStyle: {
    noTrim: false,
    required: true,
    type: "string"
  },
  responseLength: {
    noTrim: false,
    required: true,
    type: "string"
  },
  tone: {
    noTrim: false,
    required: true,
    type: "string"
  },
  sessionId: {
    type: "string",
    noTrim: false
  }
});

const projectPromptHintsInputValidator = inputSchema({
  promptHints: {
    required: true,
    type: "boolean"
  }
});

const projectCreateInputValidator = inputSchema({
  name: {
    type: "string",
    noTrim: false
  },
  repository: {
    type: "object",
    additionalProperties: true
  },
  slug: {
    type: "string",
    noTrim: false
  }
});

const projectSelectInputValidator = inputSchema({
  slug: {
    type: "string",
    noTrim: false,
    required: true
  }
});

const projectEnvReadInputValidator = inputSchema({
  environment: {
    type: "string",
    enum: Object.values(RUNTIME_CONFIG_SCOPES),
    noTrim: false
  },
  sessionId: {
    type: "string",
    noTrim: false
  }
});

const projectEnvDownloadInputValidator = inputSchema({
  environment: {
    type: "string",
    noTrim: false
  },
  sessionId: {
    type: "string",
    noTrim: false
  }
});

const projectEnvSecretRevealInputValidator = inputSchema({
  environment: {
    type: "string",
    noTrim: false
  },
  key: {
    type: "string",
    noTrim: false,
    required: true
  },
  sessionId: {
    type: "string",
    noTrim: false
  }
});

const projectEnvUserValuesInputValidator = inputSchema({
  environment: {
    type: "string",
    enum: Object.values(RUNTIME_CONFIG_SCOPES),
    noTrim: false
  },
  sessionId: {
    type: "string",
    noTrim: false
  },
  values: {
    type: "object",
    values: createSchema({
      value: { type: "string", noTrim: true, required: false },
      secret: { type: "boolean", required: false },
      remove: { type: "boolean", required: false }
    }),
    required: true
  }
});

const projectDevelopmentDatabaseScopeInputValidator = inputSchema({
  allowSharedDatabaseSessions: { type: "boolean", strictBoolean: true },
  scope: {
    type: "string",
    enum: ["project", "session"],
    noTrim: false,
    required: true
  }
});

const previewApplicationIdentitySchema = createSchema({
  name: { type: "string", minLength: 1, maxLength: 64, noTrim: false, required: true },
  type: { type: "string", enum: PREVIEW_IDENTITY_SELECTOR_TYPES, noTrim: false, required: true },
  value: { type: "string", minLength: 1, maxLength: 320, noTrim: false, required: true }
});
const previewApplicationIdentitiesInputValidator = inputSchema({
  identities: {
    type: "array",
    items: previewApplicationIdentitySchema,
    maxItems: PREVIEW_APPLICATION_IDENTITY_LIMIT,
    required: true
  },
  sessionId: {
    type: "string",
    noTrim: false
  }
});

const emptyProjectInputValidator = inputSchema({});
const projectRepositoryWorkflowInputValidator = inputSchema({ requirePullRequest: { type: "boolean", required: true } });
const issueNumber = { type: "id", required: true };
const cursor = { type: "string", maxLength: 500, nullable: true };
const search = { type: "string", maxLength: 200 };
const labels = { type: "array", items: { type: "string", minLength: 1 }, required: false, maxItems: 100 };
const issueTitle = { type: "string", minLength: 1, maxLength: 256, required: true };
const issueBody = { type: "string", noTrim: true, maxLength: 65536, required: false };
const commentBody = { ...issueBody, minLength: 1, required: true };
const issueCatalogueFields = { search, offset: { type: "integer", min: 0 }, limit: { type: "integer", min: 1, max: 20 } };
const projectIssueInputValidators = {
  list: inputSchema({ state: { type: "string", enum: ["open", "closed", "all"] }, search, cursor, labels }),
  read: inputSchema({ number: issueNumber, cursor }),
  create: inputSchema({ title: issueTitle, body: issueBody, labels }),
  edit: inputSchema({ number: issueNumber, title: issueTitle, body: { ...issueBody, required: true } }),
  comment: inputSchema({ number: issueNumber, body: commentBody, originId: { type: "string", maxLength: 200 } }),
  "edit-comment": inputSchema({
    number: issueNumber,
    commentId: { type: "string", minLength: 1, maxLength: 256, required: true },
    body: commentBody
  }),
  state: inputSchema({ number: issueNumber, state: { type: "string", enum: ["open", "closed"], required: true } }),
  labels: inputSchema(issueCatalogueFields),
  "create-label": inputSchema({
    name: { type: "string", minLength: 1, maxLength: 50, required: true },
    color: { type: "string", pattern: /^[a-f\d]{6}$/iu, required: true }
  }),
  "set-labels": inputSchema({
    number: issueNumber,
    labels: { ...labels, required: true },
    labelMode: { type: "string", enum: ["replace", "add", "remove"] }
  }),
  mentions: inputSchema({ number: { ...issueNumber, required: false }, ...issueCatalogueFields })
};
const pullRequestReviewSchema = createSchema({
  number: issueNumber,
  ...Object.fromEntries(["repository", "headRepository", "headBranch", "baseBranch"].map((key) =>
    [key, { type: "string", minLength: 1, maxLength: 4096, noTrim: true, required: true }])),
  ...Object.fromEntries(["headCommit", "baseCommit"].map((key) =>
    [key, { type: "string", pattern: /^[a-f0-9]{40,64}$/u, noTrim: true, required: true }]))
});
const pullRequestReview = { type: "object", schema: pullRequestReviewSchema, required: true };
const projectPullRequestInputValidators = {
  list: inputSchema({ state: { type: "string", enum: ["open", "closed", "merged", "all"] }, search, cursor }),
  read: inputSchema({ number: issueNumber }),
  ready: inputSchema({ number: issueNumber, review: pullRequestReview }),
  "update-branch": inputSchema({ number: issueNumber, review: pullRequestReview }),
  merge: inputSchema({
    number: issueNumber,
    review: pullRequestReview,
    mergeMethod: { type: "string", enum: ["merge", "squash", "rebase"], required: true }
  })
};

export {
  projectConnectedProjectsInputValidator,
  pullRequestReviewSchema,
  projectRepositoryBranchesInputValidator,
  projectRepositoryBranchesOverviewInputValidator,
  projectRepositoryBranchCompareInputValidator,
  emptyProjectInputValidator,
  projectRepositoryWorkflowInputValidator,
  projectIssueInputValidators,
  projectPullRequestInputValidators,
  projectRemoteInputValidator,
  projectOnboardingInputValidator,
  projectTemplateInputValidator,
  projectCollaborationInputValidator,
  projectDevelopmentDatabaseScopeInputValidator,
  projectEngineeringProfileInputValidator,
  projectEngineeringSettingsReadInputValidator,
  projectCreateInputValidator,
  projectEnvReadInputValidator,
  projectEnvDownloadInputValidator,
  projectEnvSecretRevealInputValidator,
  projectEnvUserValuesInputValidator,
  projectsReadInputValidator,
  projectPromptHintsInputValidator,
  projectSelectInputValidator,
  projectSettingsReadInputValidator,
  projectStackServiceAddInputValidator,
  projectStackServicesReadInputValidator,
  previewApplicationIdentitySchema,
  previewApplicationIdentitiesInputValidator,
  previewApplicationIdentitiesReadInputValidator
};
