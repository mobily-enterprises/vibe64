// The integrations.json that the Google Calendar flow in integrations.spec.ts
// leaves: added, saved as "Team calendar", edited by the CLI beside an unsaved
// draft, discarded and saved as "After CLI update". Only the responsive test
// pins it byte for byte (the calendar test also checks Manage events). Which
// tests start from it, and which from the token flow's file below, a seam file
// or no file, is said where integrations.spec.ts writes each test's start file.
export const INTEGRATIONS_AFTER_CALENDAR_FLOW = `{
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
    }
  },
  "registrations": {
    "google-calendar": {
      "source": "own",
      "clientId": "fixture.apps.googleusercontent.com",
      "clientSecretRef": "env:GOOGLE_CALENDAR_CLIENT_SECRET",
      "callbackUrlRef": "env:GOOGLE_CALENDAR_CALLBACK_URL"
    }
  },
  "extensions": {
    "application": {
      "keep": true
    }
  }
}
`;

// The file the responsive-tokens test leaves once it has also saved Resend and
// Firecrawl with key references after that flow; only that test pins it byte
// for byte. The tests that start from it instead of repeating the flow
// (startsAfterTokenFlow) are named where integrations.spec.ts writes each
// test's start file.
export const INTEGRATIONS_AFTER_TOKEN_FLOW = `{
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
    }
  },
  "registrations": {
    "google-calendar": {
      "source": "own",
      "clientId": "fixture.apps.googleusercontent.com",
      "clientSecretRef": "env:GOOGLE_CALENDAR_CLIENT_SECRET",
      "callbackUrlRef": "env:GOOGLE_CALENDAR_CALLBACK_URL"
    }
  },
  "extensions": {
    "application": {
      "keep": true
    }
  }
}
`;
