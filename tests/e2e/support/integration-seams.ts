// The integrations.json files that tests in integrations.spec.ts leave where a behaviour that used to run as one long
// test is split in two. The first test pins its file byte for byte; the second starts from it, so it runs in the
// state it always ran in, on another worker at the same time.

// AWS S3 saved and its session token cleared: AWS Athena saves beside it.
export const INTEGRATIONS_AFTER_AWS_S3 = `{
  "schemaVersion": 1,
  "integrations": {
    "aws-s3": {
      "provider": "aws-s3",
      "displayName": "AWS S3 account",
      "accountMode": "shared",
      "scopes": [
        "read"
      ],
      "authentication": {
        "method": "api-key",
        "secretRef": "env:AWS_SECRET_ACCESS_KEY"
      },
      "settings": {
        "region": "af-south-1",
        "accessKeyIdRef": "env:AWS_ACCESS_KEY_ID",
        "bucket": "my-app-files"
      }
    }
  },
  "registrations": {}
}
`;

// Shopify saved with client credentials and assistant access turned off: the existing Admin API token test turns it
// on again and switches the credential.
export const INTEGRATIONS_AFTER_SHOPIFY_CLIENT_CREDENTIALS = `{
  "schemaVersion": 1,
  "integrations": {
    "google-calendar": {
      "provider": "google-calendar",
      "displayName": "After CLI update",
      "accountMode": "shared",
      "scopes": [
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        "https://www.googleapis.com/auth/calendar.events.readonly"
      ],
      "authentication": {
        "method": "oauth2",
        "registrationRef": "google-calendar"
      }
    },
    "resend": {
      "provider": "resend",
      "displayName": "Resend",
      "accountMode": "shared",
      "scopes": [],
      "authentication": {
        "method": "api-key",
        "secretRef": "env:RESEND_KEY"
      }
    },
    "firecrawl": {
      "provider": "firecrawl",
      "displayName": "Firecrawl",
      "accountMode": "shared",
      "scopes": [],
      "authentication": {
        "method": "api-key",
        "secretRef": "env:FIRECRAWL_KEY"
      }
    },
    "shopify": {
      "provider": "shopify",
      "displayName": "Shopify",
      "accountMode": "shared",
      "scopes": [
        "read_products"
      ],
      "authentication": {
        "method": "oauth2",
        "registrationRef": "shopify"
      },
      "settings": {
        "shopDomain": "fixture-store.myshopify.com"
      },
      "assistantPolicy": {
        "enabled": false,
        "defaultPermission": "always",
        "actions": {
          "claim": "never",
          "products.create": "ask"
        }
      }
    }
  },
  "registrations": {
    "google-calendar": {
      "source": "own",
      "clientId": "fixture.apps.googleusercontent.com",
      "clientSecretRef": "env:GOOGLE_CALENDAR_CLIENT_SECRET",
      "callbackUrlRef": "env:GOOGLE_CALENDAR_CALLBACK_URL"
    },
    "shopify": {
      "source": "own",
      "grantType": "client_credentials",
      "clientId": "fixture-shopify-client",
      "clientSecretRef": "env:SHOPIFY_SECRET"
    }
  },
  "extensions": {
    "application": {
      "keep": true
    }
  }
}
`;

// Slack saved for an installed bot: the connected user test switches its actor and connects the shared account.
export const INTEGRATIONS_AFTER_SLACK_BOT = `{
  "schemaVersion": 1,
  "integrations": {
    "google-calendar": {
      "provider": "google-calendar",
      "displayName": "After CLI update",
      "accountMode": "shared",
      "scopes": [
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        "https://www.googleapis.com/auth/calendar.events.readonly"
      ],
      "authentication": {
        "method": "oauth2",
        "registrationRef": "google-calendar"
      }
    },
    "resend": {
      "provider": "resend",
      "displayName": "Resend",
      "accountMode": "shared",
      "scopes": [],
      "authentication": {
        "method": "api-key",
        "secretRef": "env:RESEND_KEY"
      }
    },
    "firecrawl": {
      "provider": "firecrawl",
      "displayName": "Firecrawl",
      "accountMode": "shared",
      "scopes": [],
      "authentication": {
        "method": "api-key",
        "secretRef": "env:FIRECRAWL_KEY"
      }
    },
    "slack": {
      "provider": "slack",
      "displayName": "Team Slack",
      "accountMode": "per-user",
      "scopes": [
        "channels:read",
        "channels:join"
      ],
      "authentication": {
        "method": "oauth2",
        "registrationRef": "slack"
      },
      "settings": {
        "signingSecretRef": "env:SLACK_SIGNING_SECRET",
        "actor": "bot"
      }
    }
  },
  "registrations": {
    "google-calendar": {
      "source": "own",
      "clientId": "fixture.apps.googleusercontent.com",
      "clientSecretRef": "env:GOOGLE_CALENDAR_CLIENT_SECRET",
      "callbackUrlRef": "env:GOOGLE_CALENDAR_CALLBACK_URL"
    },
    "slack": {
      "source": "own",
      "clientId": "assigned-slack-client",
      "clientSecretRef": "env:SLACK_SECRET",
      "callbackUrlRef": "env:SLACK_CALLBACK"
    }
  },
  "extensions": {
    "application": {
      "keep": true
    }
  }
}
`;

// Microsoft Word saved for each app user's own account: Microsoft PowerPoint saves beside it.
export const INTEGRATIONS_AFTER_MICROSOFT_WORD = `{
  "schemaVersion": 1,
  "integrations": {
    "google-calendar": {
      "provider": "google-calendar",
      "displayName": "After CLI update",
      "accountMode": "shared",
      "scopes": [
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        "https://www.googleapis.com/auth/calendar.events.readonly"
      ],
      "authentication": {
        "method": "oauth2",
        "registrationRef": "google-calendar"
      }
    },
    "resend": {
      "provider": "resend",
      "displayName": "Resend",
      "accountMode": "shared",
      "scopes": [],
      "authentication": {
        "method": "api-key",
        "secretRef": "env:RESEND_KEY"
      }
    },
    "firecrawl": {
      "provider": "firecrawl",
      "displayName": "Firecrawl",
      "accountMode": "shared",
      "scopes": [],
      "authentication": {
        "method": "api-key",
        "secretRef": "env:FIRECRAWL_KEY"
      }
    },
    "microsoft-word": {
      "provider": "microsoft-word",
      "displayName": "Microsoft Word files",
      "accountMode": "per-user",
      "scopes": [
        "Files.Read",
        "offline_access"
      ],
      "authentication": {
        "method": "oauth2",
        "registrationRef": "microsoft-word"
      },
      "settings": {
        "tenantId": "11111111-2222-3333-4444-555555555555"
      }
    }
  },
  "registrations": {
    "google-calendar": {
      "source": "own",
      "clientId": "fixture.apps.googleusercontent.com",
      "clientSecretRef": "env:GOOGLE_CALENDAR_CLIENT_SECRET",
      "callbackUrlRef": "env:GOOGLE_CALENDAR_CALLBACK_URL"
    },
    "microsoft-word": {
      "source": "own",
      "clientId": "assigned-microsoft-word-client",
      "clientSecretRef": "env:MICROSOFT_WORD_SECRET",
      "callbackUrlRef": "env:MICROSOFT_WORD_CALLBACK"
    }
  },
  "extensions": {
    "application": {
      "keep": true
    }
  }
}
`;
