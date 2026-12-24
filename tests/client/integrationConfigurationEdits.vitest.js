import { connectorDefinitions } from "@jskit-ai/connectors-catalog/shared";
import { expect, it } from "vitest";

import { withIntegrationAdded, withIntegrationRemoved } from "../../src/lib/integrationConfigurationEdits.js";

// Integrations' Add and Remove as they edit integrations.json: Add's fresh id and Env references, and Remove deleting
// the integration's own client registration only when nothing else uses it and it holds no client yet.

const figma = connectorDefinitions.find((entry) => entry.id === "figma");
const empty = () => ({ schemaVersion: 1, integrations: {}, registrations: {} });

it("adds a provider again under a fresh id, with its own Env references and registration", () => {
  const first = withIntegrationAdded(empty(), figma);
  expect(first.id).toBe("figma");
  expect(first.configuration.integrations.figma.authentication).toEqual({ method: "oauth2", registrationRef: "figma" });
  expect(first.configuration.registrations.figma).toMatchObject({
    source: "own", clientId: "", callbackUrlRef: "env:FIGMA_CALLBACK_URL", clientSecretRef: "env:FIGMA_CLIENT_SECRET"
  });

  const before = structuredClone(first.configuration);
  const second = withIntegrationAdded(first.configuration, figma);
  expect(second.id).toBe("figma-2");
  expect(second.configuration.integrations["figma-2"].authentication.registrationRef).toBe("figma-2");
  expect(second.configuration.registrations["figma-2"]).toMatchObject({
    callbackUrlRef: "env:FIGMA_2_CALLBACK_URL", clientSecretRef: "env:FIGMA_2_CLIENT_SECRET"
  });
  expect(first.configuration).toEqual(before);
});

it("removes an integration's own registration only while it holds no client and nothing else uses it", () => {
  const { configuration } = withIntegrationAdded(empty(), figma);
  const before = structuredClone(configuration);

  const removed = withIntegrationRemoved(configuration, "figma");
  expect(removed.integrations).toEqual({});
  expect(removed.registrations).toEqual({});
  expect(configuration).toEqual(before);

  // A registration holding a client stays, for the next integration that uses it.
  const withClient = { ...configuration, registrations: { figma: { ...configuration.registrations.figma, clientId: "client-1" } } };
  expect(withIntegrationRemoved(withClient, "figma").registrations).toEqual(withClient.registrations);

  // One that is not the integration's own stays too.
  const shared = { ...configuration, registrations: { figma: { ...configuration.registrations.figma, source: "workspace" } } };
  expect(withIntegrationRemoved(shared, "figma").registrations).toEqual(shared.registrations);

  // Two integrations on one registration: it stays until the last of them is removed.
  const two = withIntegrationAdded(configuration, figma).configuration;
  two.integrations["figma-2"].authentication.registrationRef = "figma";
  delete two.registrations["figma-2"];
  const firstGone = withIntegrationRemoved(two, "figma");
  expect(Object.keys(firstGone.registrations)).toEqual(["figma"]);
  expect(withIntegrationRemoved(firstGone, "figma-2").registrations).toEqual({});
});
