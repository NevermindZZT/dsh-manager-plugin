import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  apply,
  applyManagerAgent,
  authenticatedStartupUrl,
  authTokenFromEntries,
  Config,
  createStartupUrlProvider,
  DSH_MANAGER_SETTINGS_ENTRY_ID,
  DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID,
  DSH_MANAGER_SETTINGS_SCHEMA,
  inject,
  listenForSettingsUpdates,
  name,
  resolveDirectAccessSettings,
  resolveManagerSettings,
  resolveTunnelCredentials,
} from "../src/index.js";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const pkg = JSON.parse(
  fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
);
const dshPluginManifest = JSON.parse(
  fs.readFileSync(path.join(packageRoot, "dsh.plugin.json"), "utf8"),
);
const packageLock = JSON.parse(
  fs.readFileSync(path.join(packageRoot, "package-lock.json"), "utf8"),
);
const manifest = fs.readFileSync(
  path.join(packageRoot, "dsh.patch.yml"),
  "utf8",
);

function volatile(value) {
  return { get: () => value };
}

function serializedMeta(schema) {
  const json = schema.toJSON();
  return json.refs[String(schema.uid)]?.meta || {};
}

test("DSH 0.3.0 discovers named plugin Config and defaults", () => {
  assert.equal(Config, DSH_MANAGER_SETTINGS_SCHEMA);
  assert.equal(name, "dsh-manager-plugin");
  assert.equal(typeof apply, "function");
  assert.deepEqual(inject, ["webServer", "connection"]);
  assert.equal(DSH_MANAGER_SETTINGS_ENTRY_ID, "dsh-manager-plugin");
  assert.equal(pkg.version, "0.6.0");
  assert.equal(dshPluginManifest.version, pkg.version);
  assert.equal(packageLock.version, pkg.version);
  assert.equal(packageLock.packages[""].version, pkg.version);
  assert.deepEqual(packageLock.packages[""].engines, pkg.engines);
  assert.equal(pkg.engines.dsh, ">=0.3.0-rc.1");
  assert.match(manifest, /id: dsh-manager-plugin/);
  const defaults = Object.fromEntries(
    Object.entries(DSH_MANAGER_SETTINGS_SCHEMA({}))
      .map(([key, value]) => [
        key,
        typeof value?.get === "function" ? value.get() : value,
      ])
      .filter(([, value]) => value !== undefined),
  );
  assert.deepEqual(defaults, {
    enabled: true,
    serverUrl: "",
    pairingCode: "",
    name: "dsh-plugin",
    instanceId: "default",
    directAccessEnabled: false,
    directAccessHost: "127.0.0.1",
    directAccessPort: 3081,
  });
});

test("Manager bundle disables auto picker and mounts only the Host browse backend", () => {
  assert.match(
    manifest,
    /- id: directory-picker\s+name: '@deepseek-ai\/dsh-host-directory-picker-auto'\s+disabled: true/,
  );
  assert.match(
    manifest,
    /id: dsh-manager-directory-picker-browse-host\s+name: '@deepseek-ai\/dsh-host-directory-picker-browse'/,
  );
  // DSH 0.3.0 registers both browser picker factories in dsh-web-app itself;
  // re-inserting the client module would mount the same plugin twice.
  assert.doesNotMatch(
    manifest,
    /@deepseek-ai\/dsh-client-ui-directory-picker-browse/,
  );
});

test("every editable field serializes volatile metadata and pairing code is secret", () => {
  const fields = DSH_MANAGER_SETTINGS_SCHEMA.dict;
  for (const key of [
    "enabled",
    "serverUrl",
    "pairingCode",
    "name",
    "instanceId",
    "directAccessEnabled",
    "directAccessHost",
    "directAccessPort",
    "directAccessPassword",
  ]) {
    assert.equal(fields[key].meta.volatile, true, key);
    assert.equal(serializedMeta(fields[key]).volatile, true, key);
  }
  assert.equal(fields.pairingCode.meta.role, "secret");
  assert.equal(serializedMeta(fields.pairingCode).role, "secret");
  assert.equal(fields.directAccessPassword.meta.role, "secret");
  assert.equal(serializedMeta(fields.directAccessPassword).role, "secret");
});

test("direct access settings default closed and resolve independently of Manager URL", () => {
  const config = {
    directAccessEnabled: volatile(false),
    directAccessHost: volatile("127.0.0.1"),
    directAccessPort: volatile(3081),
    directAccessPassword: volatile("direct-secret"),
  };
  assert.deepEqual(resolveDirectAccessSettings(config), {
    enabled: false,
    host: "127.0.0.1",
    port: 3081,
    password: "direct-secret",
    passwordConfigured: true,
  });
  assert.deepEqual(
    resolveDirectAccessSettings(config, {
      directAccessEnabled: true,
      directAccessHost: "0.0.0.0",
      directAccessPort: 43123,
    }),
    {
      enabled: true,
      host: "0.0.0.0",
      port: 43123,
      password: "direct-secret",
      passwordConfigured: true,
    },
  );
  const settingsSecret = resolveDirectAccessSettings(
    {
      directAccessEnabled: volatile(true),
      directAccessHost: volatile("0.0.0.0"),
      directAccessPort: volatile(43123),
      directAccessPassword: volatile(""),
    },
    undefined,
    {
      directAccessPassword: "secret-from-settings",
      directAccessPasswordConfigured: true,
    },
  );
  assert.equal(settingsSecret.password, "secret-from-settings");
  assert.equal(settingsSecret.passwordConfigured, true);
  const noPassword = resolveDirectAccessSettings(
    {
      directAccessEnabled: volatile(true),
      directAccessHost: volatile("0.0.0.0"),
      directAccessPort: volatile(43123),
      directAccessPassword: volatile("stale-value"),
    },
    undefined,
    { directAccessPassword: "", directAccessPasswordConfigured: false },
  );
  assert.equal(noPassword.password, "");
  assert.equal(noPassword.passwordConfigured, false);
});

test("legacy saved connection settings survive empty DSH Config defaults", () => {
  const saved = {
    serverUrl: "http://legacy-manager:10090",
    pairingCode: "legacy-pairing",
    name: "legacy-agent",
    instanceId: "legacy-instance",
    agentId: "saved-agent",
    agentToken: "saved-token",
  };
  const config = {
    enabled: volatile(true),
    serverUrl: volatile(""),
    pairingCode: volatile(""),
    name: volatile("dsh-plugin"),
    instanceId: volatile("default"),
  };
  assert.deepEqual(resolveManagerSettings(config, saved, {}), {
    enabled: true,
    serverUrl: saved.serverUrl,
    pairingCode: saved.pairingCode,
    name: saved.name,
    instanceId: saved.instanceId,
  });
});

test("explicit DSH Config overrides win, including an intentionally blank URL", () => {
  const saved = {
    serverUrl: "http://legacy-manager:10090",
    pairingCode: "legacy-pairing",
    name: "legacy-agent",
    instanceId: "legacy-instance",
  };
  const config = {
    enabled: volatile(false),
    serverUrl: volatile(""),
    pairingCode: volatile("new-pairing"),
    name: volatile("configured-agent"),
    instanceId: volatile("configured-instance"),
  };
  assert.deepEqual(
    resolveManagerSettings(
      config,
      saved,
      {},
      {
        serverUrl: "",
        pairingCode: "new-pairing",
        name: "configured-agent",
        instanceId: "configured-instance",
      },
    ),
    {
      enabled: false,
      serverUrl: "",
      pairingCode: "new-pairing",
      name: "configured-agent",
      instanceId: "configured-instance",
    },
  );
});

test("changing pairing code keeps valid saved Agent credentials for reconnect", () => {
  const saved = {
    serverUrl: "http://manager:10090",
    pairingCode: "old-pairing",
    agentId: "saved-agent",
    agentToken: "saved-token",
  };
  const settings = {
    enabled: true,
    serverUrl: saved.serverUrl,
    pairingCode: "new-pairing",
    name: "dsh-plugin",
    instanceId: "default",
  };
  const credentials = resolveTunnelCredentials({}, saved, settings, false, {});
  assert.equal(credentials.agentId, saved.agentId);
  assert.equal(credentials.agentToken, saved.agentToken);
  assert.equal(credentials.pairingChanged, true);
  assert.equal(credentials.allowEnrollment, true);
});

test("rc.2 SettingsForms revisions refresh only this plugin's config", () => {
  const documentUpdateListeners = new Map();
  let user = { serverUrl: "http://initial-manager:10090" };
  let revision = 1;
  let describeCalls = 0;
  const updates = [];
  const ctx = {
    inject(services, callback) {
      assert.deepEqual(services, ["settings"]);
      callback({
        settings: {
          describe(options) {
            describeCalls++;
            assert.deepEqual(options, { redactSecrets: true });
            return [
              {
                ns: "other-plugin",
                user: { serverUrl: "http://other:10090" },
                revision: 7,
              },
              { ns: DSH_MANAGER_SETTINGS_ENTRY_ID, user, revision },
            ];
          },
        },
        on(event, listener) {
          assert.equal(event, "settings/document-updated");
          documentUpdateListeners.set(event, listener);
        },
      });
    },
  };

  listenForSettingsUpdates(ctx, (nextUser) => updates.push(nextUser));
  assert.deepEqual(updates, [user]);
  assert.equal(updates[0].pairingCode, undefined);
  const initialDescribeCalls = describeCalls;
  const onDocumentUpdated = documentUpdateListeners.get(
    "settings/document-updated",
  );

  onDocumentUpdated("other-plugin", 8);
  assert.equal(describeCalls, initialDescribeCalls);
  assert.equal(updates.length, 1);

  user = { serverUrl: "http://updated-manager:10090" };
  revision = 2;
  onDocumentUpdated(DSH_MANAGER_SETTINGS_ENTRY_ID, revision);
  assert.equal(describeCalls, initialDescribeCalls + 1);
  assert.deepEqual(updates[1], user);

  onDocumentUpdated(DSH_MANAGER_SETTINGS_ENTRY_ID, revision);
  onDocumentUpdated(DSH_MANAGER_SETTINGS_ENTRY_ID, 1);
  assert.equal(describeCalls, initialDescribeCalls + 1);
  assert.equal(updates.length, 2);

  user = { ...user, name: "updated-agent" };
  revision = 3;
  onDocumentUpdated(DSH_MANAGER_SETTINGS_ENTRY_ID, revision);
  assert.equal(describeCalls, initialDescribeCalls + 2);
  assert.deepEqual(updates[2], user);
});

test("direct password resolves only from this plugin's local secret slot", () => {
  const documentUpdated = new Map();
  let fullDescribeCalls = 0;
  let result;
  const ctx = {
    inject(services, callback) {
      assert.deepEqual(services, ["settings"]);
      callback({
        settings: {
          describe(options) {
            if (options?.redactSecrets === true)
              return [
                {
                  ns: DSH_MANAGER_SETTINGS_ENTRY_ID,
                  user: { directAccessEnabled: true },
                  revision: 1,
                  secrets: [{ path: ["directAccessPassword"], set: true }],
                },
              ];
            fullDescribeCalls++;
            return [
              {
                ns: "other-plugin",
                value: { apiToken: "must-not-escape" },
              },
              {
                ns: DSH_MANAGER_SETTINGS_ENTRY_ID,
                value: { directAccessPassword: "test-secret-123" },
                user: { directAccessPassword: "test-secret-123" },
              },
            ];
          },
        },
        on(event, listener) {
          documentUpdated.set(event, listener);
        },
      });
    },
  };
  listenForSettingsUpdates(ctx, (user, secrets) => {
    result = { user, secrets };
  });
  assert.equal(fullDescribeCalls, 1);
  assert.deepEqual(result, {
    user: { directAccessEnabled: true },
    secrets: {
      directAccessPassword: "test-secret-123",
      directAccessPasswordConfigured: true,
    },
  });
  assert.equal(Object.hasOwn(result.secrets, "apiToken"), false);
});

test("SettingsForms listener accepts the scoped profile entry ID", () => {
  let currentUser = { name: "scoped-agent" };
  let revision = 1;
  let describeCalls = 0;
  let documentUpdated;
  const updates = [];
  const ctx = {
    inject(services, callback) {
      assert.deepEqual(services, ["settings"]);
      callback({
        settings: {
          describe(options) {
            describeCalls++;
            assert.deepEqual(options, { redactSecrets: true });
            return [
              {
                ns: DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID,
                user: currentUser,
                revision,
              },
            ];
          },
        },
        on(event, listener) {
          assert.equal(event, "settings/document-updated");
          documentUpdated = listener;
        },
      });
    },
  };

  listenForSettingsUpdates(ctx, (user) => updates.push(user));
  assert.deepEqual(updates, [{ name: "scoped-agent" }]);
  currentUser = { name: "updated-scoped-agent" };
  revision = 2;
  documentUpdated(DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID, revision);
  assert.deepEqual(updates[1], currentUser);
  const callsAfterUpdate = describeCalls;
  documentUpdated(DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID, revision);
  documentUpdated(DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID, 1);
  assert.equal(describeCalls, callsAfterUpdate);
  assert.equal(updates.length, 2);
});

test("RC2 package branding and ConfigForms client resolve scoped namespace", async () => {
  assert.equal(pkg.icon, "./icon.svg");
  assert.equal(pkg.exports["./locale/*.json"], "./locale/*.json");
  assert.ok(pkg.files.includes("icon.svg"));
  assert.ok(pkg.files.includes("locale"));
  const icon = fs.readFileSync(path.join(packageRoot, "icon.svg"), "utf8");
  assert.match(icon, /^<svg\b/);
  assert.ok(Buffer.byteLength(icon) < 256 * 1024);
  assert.doesNotMatch(icon, /<script\b|(?:href|src)=["']https?:\/\//i);
  const titleEn = JSON.parse(
    fs.readFileSync(path.join(packageRoot, "locale", "en.json"), "utf8"),
  );
  const titleZh = JSON.parse(
    fs.readFileSync(path.join(packageRoot, "locale", "zh-CN.json"), "utf8"),
  );
  assert.equal(titleEn.meta.title, "dsh-manager Remote Access");
  assert.equal(titleZh.meta.title, "dsh-manager 远程接入");
  assert.equal(pkg.dsh.client.platform, "web");
  assert.ok(
    pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-settings"),
  );
  assert.ok(
    pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-primitives"),
  );
  // DSH 0.3.0 dropped these client packages; naming them would stall the
  // module's load order.
  assert.equal(
    pkg.dsh.client.inject.includes(
      "@deepseek-ai/dsh-client-ui-settings-plugins",
    ),
    false,
  );
  assert.equal(
    pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-runtime"),
    false,
  );
  assert.ok(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-slots"));
  assert.equal(pkg.exports["./client"], "./lib/client.js");
  assert.equal(pkg.files.includes("lib"), true);

  const clientBundle = fs.readFileSync(
    path.join(packageRoot, "lib", "client.js"),
    "utf8",
  );
  let definition;
  runInNewContext(clientBundle, {
    navigator: { language: "zh-CN" },
    window: {
      __ModuleLoader__: {
        load(value) {
          definition = value;
        },
      },
    },
  });
  assert.equal(definition.id, pkg.name);

  const registrations = [];
  const disposers = [];
  const mutations = [];
  const scope = {
    getSnapshot: () => ({
      status: "ready",
      value: {
        enabled: true,
        serverUrl: "",
        name: "dsh-plugin",
        instanceId: "default",
        directAccessEnabled: false,
        directAccessHost: "127.0.0.1",
        directAccessPort: 3081,
        directAccessPassword: "",
      },
      base: {},
      user: {},
      revision: 2,
      writable: true,
      mode: "host",
    }),
    subscribe: () => () => {},
    set: async () => true,
    mutate: async (operations) => {
      mutations.push(operations);
      return true;
    },
  };
  let formModel;
  class FakeSettingsFormModel {
    constructor(formScope, specs, secrets) {
      this.scope = formScope;
      this.specs = specs;
      this.secrets = secrets;
      formModel = this;
    }
    shell() {
      return {
        available: true,
        writable: true,
        dirty: false,
        invalid: false,
        saving: false,
        failed: false,
      };
    }
    field(field) {
      const value = this.scope.getSnapshot().value[field];
      return {
        text:
          field === "enabled" ? String(value !== false) : String(value ?? ""),
        overridden: false,
        invalid: false,
      };
    }
    bind(project) {
      this.state = project();
      return { getSnapshot: () => this.state, subscribe: () => () => {} };
    }
    actions() {
      return { edit() {}, resetField() {}, save() {}, discard() {} };
    }
    dispose() {
      this.disposed = true;
    }
  }
  const primitives = {
    SettingsFormModel: FakeSettingsFormModel,
    SettingsForm() {},
    SettingsValueField() {},
    SettingsSecretField() {},
    Switch() {},
    Button() {},
    settingsTextField: (field) => ({ field }),
  };
  const element = (type, props) => ({ type, props });
  const clientPlugin = definition.factory((id) => {
    if (id === "react/jsx-runtime") return { jsx: element, jsxs: element };
    if (id === "@deepseek-ai/dsh-client-ui-primitives") return primitives;
    throw new Error("unexpected client dependency: " + id);
  });
  assert.equal(clientPlugin.name, pkg.name);
  assert.equal(Array.from(clientPlugin.inject).join(","), "slots");

  const forms = {
    get(namespace) {
      assert.equal(namespace, DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID);
      return scope;
    },
    describe() {
      return {
        getSnapshot: () => ({
          view: {
            namespaces: [
              {
                ns: DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID,
                secrets: [
                  { path: ["pairingCode"], set: true },
                  { path: ["directAccessPassword"], set: true },
                ],
              },
            ],
          },
        }),
      };
    },
    whileServed(namespaces, register) {
      const watched = Array.from(namespaces);
      assert.ok(watched.includes(DSH_MANAGER_SETTINGS_ENTRY_ID));
      assert.ok(watched.includes(DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID));
      return register(new Set([DSH_MANAGER_SETTINGS_ENTRY_PACKAGE_ID]));
    },
  };
  const clientContext = {
    configForms: forms,
    slots: {
      inject(slot, register) {
        assert.equal(slot, "plugins.bundle.config");
        return register();
      },
      register(metadata, component) {
        registrations.push({ metadata, component });
        return () => {};
      },
    },
    effect(effect) {
      disposers.push(effect());
    },
  };
  clientPlugin.apply({
    inject(services, callback) {
      assert.equal(Array.from(services).join(","), "configForms");
      callback(clientContext);
    },
  });
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].metadata.name, "plugins.bundle.config");
  assert.equal(registrations[0].metadata.key, pkg.name);
  assert.equal(typeof registrations[0].component, "function");
  const card = registrations[0].component({
    useManagerSettings: (selector) => selector(formModel.state),
    edit() {},
    resetField() {},
    save() {},
    discard() {},
    clearDirectAccessPassword: async () => true,
  });
  const rows = card.props.children.props.children;
  assert.equal(rows.length, 13);
  assert.equal(rows[0].type, "h3");
  assert.equal(rows[1].type, primitives.Switch);
  assert.equal(rows[2].type, primitives.SettingsValueField);
  assert.equal(rows[3].type, primitives.SettingsSecretField);
  assert.equal(rows[3].props.configured, true);
  assert.equal(rows[3].props.label, "首次配对码");
  assert.equal(rows[6].type, "h3");
  assert.equal(rows[7].type, primitives.Switch);
  assert.equal(rows[8].type, primitives.SettingsValueField);
  assert.equal(rows[9].type, primitives.SettingsValueField);
  assert.equal(rows[10].type, primitives.SettingsSecretField);
  assert.equal(rows[10].props.configured, true);
  assert.equal(rows[10].props.label, "直连访问密码");
  assert.equal(rows[11].type, primitives.Button);
  assert.equal(rows[11].props.children, "清除已保存密码（恢复无密码访问）");
  assert.equal(formModel.state.pairingCodeConfigured, true);
  assert.equal(formModel.state.directAccessPasswordConfigured, true);
  const injected = registrations[0].metadata.inject();
  assert.equal(typeof injected.clearDirectAccessPassword, "function");
  await injected.clearDirectAccessPassword();
  assert.deepEqual(JSON.parse(JSON.stringify(mutations)), [
    [{ op: "unset", path: ["directAccessPassword"] }],
  ]);
  for (const dispose of disposers) dispose?.();
  assert.equal(formModel.disposed, true);
});

test("client fills all four workspace directory flows and tolerates DSH 0.3 slots", () => {
  const clientBundle = fs.readFileSync(
    path.join(packageRoot, "lib", "client.js"),
    "utf8",
  );
  let definition;
  runInNewContext(clientBundle, {
    navigator: { language: "en-US" },
    window: {
      __ModuleLoader__: {
        load(value) {
          definition = value;
        },
      },
    },
  });
  const clientPlugin = definition.factory((id) => {
    if (id === "react/jsx-runtime") return { jsx() {}, jsxs() {} };
    if (id === "@deepseek-ai/dsh-client-ui-primitives")
      return { settingsTextField: (field) => ({ field }) };
    throw new Error("unexpected client dependency: " + id);
  });

  const applyWithSlots = (declaredHoles) => {
    const factories = [];
    const registrations = [];
    const injectedHoles = [];
    let injectedServices;
    const slots = {
      registerFactory(options, component) {
        factories.push({ options, component });
        return () => {};
      },
      inject(hole, register) {
        injectedHoles.push(hole);
        return declaredHoles.has(hole) ? register() : () => {};
      },
      register(metadata, component) {
        registrations.push({ metadata, component });
        return () => {};
      },
    };
    clientPlugin.apply({
      slots,
      inject(services) {
        injectedServices = Array.from(services);
      },
    });
    return { factories, registrations, injectedHoles, injectedServices };
  };

  const allHoles = [
    "conversation.hero.workspace.directoryFlow",
    "sidebar.workspaces.directoryFlow",
    "workspace.picker.directoryFlow",
    "workspace.dialogs.directoryFlow",
  ];
  const current = applyWithSlots(new Set(allHoles));
  assert.deepEqual(current.injectedHoles, allHoles);
  assert.deepEqual(current.injectedServices, ["configForms"]);
  assert.equal(current.factories.length, 1);
  assert.equal(current.factories[0].options.name, "directory.browser");
  assert.equal(current.factories[0].options.scope, "root");
  const factoryInject = current.factories[0].options.inject();
  assert.equal(factoryInject.surface, "directory.browser.web");
  assert.deepEqual(
    Array.from(current.registrations, (entry) => entry.metadata.name),
    allHoles,
  );

  const owner = {
    open: true,
    busy: false,
    onPicked() {},
    onCancel() {},
    onError() {},
  };
  const assertOwnerProps = (props) => {
    assert.deepEqual(Object.keys(props).sort(), Object.keys(owner).sort());
    for (const key of Object.keys(owner)) assert.equal(props[key], owner[key]);
  };
  for (const { component } of current.registrations) {
    const calls = [];
    const rendered = component({
      ...owner,
      renderFactorySlot(surface, props, options) {
        calls.push({ surface, props, options });
        return "directory-flow";
      },
    });
    assert.equal(rendered, "directory-flow");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].surface, "directory.browser");
    assert.equal(calls[0].options.fallback, null);
    assertOwnerProps(calls[0].props);
  }
  const factoryCalls = [];
  const factoryRendered = current.factories[0].component({
    ...owner,
    surface: factoryInject.surface,
    renderFactorySlot(surface, props, options) {
      factoryCalls.push({ surface, props, options });
      return "browse-flow";
    },
  });
  assert.equal(factoryRendered, "browse-flow");
  assert.equal(factoryCalls.length, 1);
  assert.equal(factoryCalls[0].surface, "directory.browser.web");
  assert.equal(factoryCalls[0].options.fallback, null);
  assertOwnerProps(factoryCalls[0].props);

  const legacy = applyWithSlots(new Set(allHoles.slice(0, 3)));
  assert.deepEqual(legacy.injectedHoles, allHoles);
  assert.equal(legacy.registrations.length, 3);
  assert.deepEqual(
    legacy.registrations.map((entry) => entry.metadata.name),
    allHoles.slice(0, 3),
  );
});

test("settings updates rebuild the tunnel and preserve saved Agent credentials", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "dsh-manager-plugin-"),
  );
  const statePath = path.join(directory, "manager-agent.json");
  const saved = {
    serverUrl: "http://old-manager:10090",
    pairingCode: "old-pairing",
    name: "legacy-agent",
    instanceId: "legacy-instance",
    agentId: "saved-agent",
    agentToken: "saved-token",
  };
  fs.writeFileSync(statePath, JSON.stringify(saved));

  const current = {
    enabled: true,
    serverUrl: "",
    pairingCode: "",
    name: "dsh-plugin",
    instanceId: "default",
  };
  let user = {};
  let settingsRevision = 0;
  const listeners = new Map();
  const tunnels = [];
  class FakeTunnel {
    constructor(options) {
      this.options = options;
      this.closed = false;
      tunnels.push(this);
    }
    start() {
      return Promise.resolve();
    }
    close() {
      this.closed = true;
    }
  }
  const ctx = {
    webServer: { port: 12345 },
    entryUrlListeners: [],
    on(event, listener) {
      assert.equal(event, "webserver/entry-url");
      this.entryUrlListeners.push(listener);
    },
    inject(services, callback) {
      assert.deepEqual(services, ["settings"]);
      callback({
        settings: {
          describe: (options) => {
            assert.deepEqual(options, { redactSecrets: true });
            return [
              {
                ns: DSH_MANAGER_SETTINGS_ENTRY_ID,
                user,
                revision: settingsRevision,
              },
            ];
          },
        },
        on(event, listener) {
          assert.equal(event, "settings/document-updated");
          listeners.set(event, listener);
        },
      });
    },
  };
  let pairingCodeSet = false;
  const config = {
    statePath,
    enabled: {
      get: () => current.enabled,
      set: (value) => {
        current.enabled = value;
      },
    },
    serverUrl: {
      get: () => current.serverUrl,
      set: (value) => {
        current.serverUrl = value;
      },
    },
    pairingCode: {
      get: () => current.pairingCode,
      set: () => {
        pairingCodeSet = true;
      },
    },
    name: {
      get: () => current.name,
      set: (value) => {
        current.name = value;
      },
    },
    instanceId: {
      get: () => current.instanceId,
      set: (value) => {
        current.instanceId = value;
      },
    },
  };
  const pauseForSync = () => new Promise((resolve) => setTimeout(resolve, 10));
  const publishEntryUrl = () => {
    for (const listener of ctx.entryUrlListeners)
      listener("http://127.0.0.1:12345/", [
        { label: "dsh web", url: "http://127.0.0.1:12345/?token=launch" },
      ]);
  };
  let dispose;
  try {
    dispose = applyManagerAgent(ctx, config, FakeTunnel, {});
    publishEntryUrl();
    await pauseForSync();
    assert.equal(tunnels.length, 1);
    assert.equal(tunnels[0].options.serverUrl, saved.serverUrl);
    assert.equal(config.serverUrl.get(), saved.serverUrl);
    assert.equal(config.name.get(), saved.name);
    assert.equal(config.instanceId.get(), saved.instanceId);
    assert.equal(config.pairingCode.get(), "");
    assert.equal(pairingCodeSet, false);
    assert.equal(tunnels[0].options.agentId, saved.agentId);
    assert.equal(tunnels[0].options.agentToken, saved.agentToken);

    current.serverUrl = "http://new-manager:10090";
    user = { ...user, serverUrl: current.serverUrl };
    settingsRevision++;
    listeners.get("settings/document-updated")(
      DSH_MANAGER_SETTINGS_ENTRY_ID,
      settingsRevision,
    );
    await pauseForSync();
    assert.equal(tunnels.length, 2);
    assert.equal(tunnels[0].closed, true);
    assert.equal(tunnels[1].options.serverUrl, current.serverUrl);
    assert.equal(tunnels[1].options.agentId, "");
    assert.equal(tunnels[1].options.agentToken, "");
    assert.equal(tunnels[1].options.allowEnrollment, true);
    let persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(persisted.agentId, saved.agentId);
    assert.equal(persisted.agentToken, saved.agentToken);

    current.pairingCode = "new-pairing";
    settingsRevision++;
    listeners.get("settings/document-updated")(
      DSH_MANAGER_SETTINGS_ENTRY_ID,
      settingsRevision,
    );
    await pauseForSync();
    assert.equal(tunnels.length, 3);
    assert.equal(tunnels[1].closed, true);
    assert.equal(tunnels[2].options.serverUrl, current.serverUrl);
    assert.equal(tunnels[2].options.agentId, saved.agentId);
    assert.equal(tunnels[2].options.agentToken, saved.agentToken);
    assert.equal(tunnels[2].options.allowEnrollment, true);
    persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(persisted.agentId, saved.agentId);
    assert.equal(persisted.agentToken, saved.agentToken);
  } finally {
    dispose?.();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("direct access listener starts without a Manager URL and closes on plugin disposal", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "dsh-manager-plugin-direct-"),
  );
  const statePath = path.join(directory, "manager-agent.json");
  const revision = 1;
  const user = {
    directAccessEnabled: true,
    directAccessHost: "127.0.0.1",
    directAccessPort: 43123,
  };
  const listeners = new Map();
  const servers = [];
  const tunnels = [];
  class FakeTunnel {
    constructor(options) {
      this.options = options;
      tunnels.push(this);
    }
    start() {
      return Promise.resolve();
    }
    close() {}
  }
  class FakeDirectServer {
    constructor(options) {
      this.options = options;
      this.started = false;
      this.closed = false;
      servers.push(this);
    }
    start() {
      this.started = true;
      return Promise.resolve({
        host: this.options.host,
        port: this.options.port,
      });
    }
    close() {
      this.closed = true;
      return Promise.resolve();
    }
  }
  const ctx = {
    webServer: { port: 12345 },
    entryUrlListeners: [],
    on(event, listener) {
      assert.equal(event, "webserver/entry-url");
      this.entryUrlListeners.push(listener);
    },
    inject(services, callback) {
      assert.deepEqual(services, ["settings"]);
      callback({
        settings: {
          describe: () => [
            { ns: DSH_MANAGER_SETTINGS_ENTRY_ID, user, revision },
          ],
        },
        on(event, listener) {
          listeners.set(event, listener);
        },
      });
    },
  };
  const config = {
    statePath,
    enabled: volatile(true),
    serverUrl: volatile(""),
    pairingCode: volatile(""),
    name: volatile("dsh-plugin"),
    instanceId: volatile("default"),
    directAccessEnabled: volatile(false),
    directAccessHost: volatile("127.0.0.1"),
    directAccessPort: volatile(3081),
    directAccessPassword: volatile("loopback-password"),
  };
  const pauseForSync = () => new Promise((resolve) => setTimeout(resolve, 20));
  const publishEntryUrl = () => {
    for (const listener of ctx.entryUrlListeners)
      listener("http://127.0.0.1:12345/", [
        { label: "dsh web", url: "http://127.0.0.1:12345/?token=launch" },
      ]);
  };
  let dispose;
  try {
    dispose = applyManagerAgent(ctx, config, FakeTunnel, {}, FakeDirectServer);
    publishEntryUrl();
    await pauseForSync();
    assert.equal(tunnels.length, 0);
    assert.equal(servers.length, 1);
    assert.equal(servers[0].started, true);
    assert.equal(servers[0].options.host, "127.0.0.1");
    assert.equal(servers[0].options.port, 43123);
    assert.equal(servers[0].options.localOrigin, "http://127.0.0.1:12345");
    assert.equal(
      servers[0].options.startupUrl,
      "http://127.0.0.1:12345/?token=launch",
    );
    await dispose();
    assert.equal(servers[0].closed, true);
  } finally {
    await dispose?.();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("DSH 0.3.0 launch token is read from the published entry URL", () => {
  assert.equal(authTokenFromEntries(undefined), "");
  assert.equal(authTokenFromEntries([]), "");
  assert.equal(authTokenFromEntries([{ label: "dsh web" }]), "");
  assert.equal(authTokenFromEntries([{ url: "not a url" }]), "");
  assert.equal(
    authTokenFromEntries([
      { label: "plain", url: "https://public.example/ui/" },
      {
        label: "dsh web",
        url: "https://public.example/ui/?token=launch-signal",
        open: true,
      },
    ]),
    "launch-signal",
  );
  // The published URL may carry a --public-url authority the Host cannot dial.
  assert.equal(
    authenticatedStartupUrl("http://127.0.0.1:3080", "launch-signal"),
    "http://127.0.0.1:3080/?token=launch-signal",
  );
  assert.equal(authenticatedStartupUrl("http://127.0.0.1:3080/", ""), "");
  assert.equal(authenticatedStartupUrl("not a url", "launch-signal"), "");
});

test("startup URL provider captures the token after the whole entry-url emit", async () => {
  let observe;
  let captures = 0;
  const ctx = {
    webServer: { port: 4321 },
    on(event, listener) {
      assert.equal(event, "webserver/entry-url");
      observe = listener;
    },
  };
  const provider = createStartupUrlProvider(ctx, {
    waitMs: 60_000,
    onCapture: () => captures++,
  });
  const entries = [];
  // The Token plugin appends its signed entry after earlier listeners ran.
  observe("https://public.example/", entries);
  entries.push({
    label: "dsh web",
    url: "https://public.example/?token=launch-signal",
    open: true,
  });
  await provider.ready();
  assert.equal(captures, 1);
  assert.equal(
    provider.current(),
    "http://127.0.0.1:4321/?token=launch-signal",
  );
  // The origin stays lazy so a port that settles later is still correct.
  ctx.webServer.port = 9999;
  assert.equal(
    provider.current(),
    "http://127.0.0.1:9999/?token=launch-signal",
  );
  provider.dispose();
});

test("startup URL provider settles without a token so the tunnel still starts", async () => {
  const ctx = { webServer: { port: 4321 }, on() {} };
  const provider = createStartupUrlProvider(ctx, { waitMs: 5 });
  // The provider's own timer is unref'd so it never holds the process open.
  const keepAlive = setTimeout(() => {}, 1000);
  await provider.ready();
  clearTimeout(keepAlive);
  assert.equal(provider.current(), "");
  provider.dispose();
});
