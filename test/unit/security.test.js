const { it, mock, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("module");
const { installServer, latestServerVersion } = require("../../lib/server");
const { dependencies, overrides } = require("../../package.json");

it("keeps the legacy CLI fixture on the adapter's managed dependency policy", () => {
  const fixture = require("../../spec/fixtures/legacy-cli/package.json");
  assert.equal(fixture.dependencies.graphql, dependencies.graphql);
  assert.deepEqual(fixture.overrides, overrides);
});

it("declares the managed installer only when IDE can enforce its npm policy", () => {
  const { consumeIde } = require("../../lib/main");
  const { installServer: currentInstallServer } = require("../../lib/server");
  const { overrides: currentOverrides } = require("../../package.json");
  const registerAdapter = mock.fn();

  consumeIde({ registerAdapter });
  const bundled = registerAdapter.mock.calls.at(-1).arguments[0];
  assert.equal(bundled.bundledServer, true);
  assert.equal(bundled.installServer, undefined);
  assert.equal(typeof bundled.resolveServer, "function");

  consumeIde({ registerAdapter, supportsInstallServerNpmOverrides: true });
  const managed = registerAdapter.mock.calls.at(-1).arguments[0];
  assert.equal(managed.installServer, currentInstallServer);
  assert.equal(managed.installServerNpmOverrides, currentOverrides);
  assert.equal(managed.installServerNpmOverrides["graphql-config@^6"].minimatch, "11.0.26");
});

describe("GraphQL managed dependency policy", () => {
  let storagePath;
  let api;
  let signal;

  beforeEach(() => {
    storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-graphql-install-"));
    fs.writeFileSync(
      path.join(storagePath, "package.json"),
      JSON.stringify({ private: true, overrides }),
    );
    signal = new AbortController().signal;
    api = {
      signal,
      npmPackageLatestVersion: mock.fn(async (_name, options) =>
        options?.tag === "rc" ? "4.0.0-rc.2" : "3.5.0",
      ),
      npmPackageInstalledVersion: mock.fn(() => "4.0.0-rc.2"),
      npmInstallPackage: mock.fn(async () => {
        const manifest = JSON.parse(
          fs.readFileSync(path.join(storagePath, "package.json"), "utf8"),
        );
        assert.equal(manifest.private, true);
        assert.deepEqual(manifest.overrides, overrides);
      }),
      setServerInstallationStatus: mock.fn(),
    };
  });

  afterEach(() => fs.rmSync(storagePath, { recursive: true, force: true }));

  it("uses the staged dependency fixes to install the runtime and requested official CLI", async () => {
    const result = await installServer({ storagePath, version: "4.0.0-rc.2", api, signal });
    assert.equal(api.npmPackageLatestVersion.mock.callCount(), 0);
    assert.deepEqual(
      api.npmInstallPackage.mock.calls.map((call) => call.arguments),
      [
        ["graphql", "17.1.0", storagePath, { signal }],
        ["graphql-language-service-cli", "4.0.0-rc.2", storagePath, { signal }],
      ],
    );
    assert.deepEqual(result, {
      module: "node_modules/graphql-language-service-cli/package.json",
      version: "4.0.0-rc.2",
    });
  });

  it("discovers the latest official CLI and records its installed version", async () => {
    api.npmPackageInstalledVersion.mock.mockImplementation(() => "4.0.0-rc.2");
    const result = await installServer({ storagePath, api, signal });
    assert.ok(
      api.npmPackageLatestVersion.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "graphql-language-service-cli",
          {
            signal,
          },
        ]),
      ),
    );
    assert.ok(
      api.npmPackageLatestVersion.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "graphql-language-service-cli",
          {
            signal,
            tag: "rc",
          },
        ]),
      ),
    );
    assert.equal(result.version, "4.0.0-rc.2");
    assert.equal(await latestServerVersion(api), "4.0.0-rc.2");
  });

  it("uses a compatible stable release once it supersedes the release candidate", async () => {
    api.npmPackageLatestVersion.mock.mockImplementation(async () => "4.0.0");
    assert.equal(await latestServerVersion(api), "4.0.0");
    assert.deepEqual(
      api.npmPackageLatestVersion.mock.calls.map((call) => call.arguments),
      [["graphql-language-service-cli", {}]],
    );
  });

  it("refuses a managed server whose peer contract does not support GraphQL 17", async () => {
    await assert.rejects(installServer({ storagePath, version: "3.5.0", api, signal }), {
      message: /CLI 4/,
    });
    assert.equal(api.npmInstallPackage.mock.callCount(), 0);
  });

  it("cancels before installing the CLI when the runtime installation is interrupted", async () => {
    const controller = new AbortController();
    const reason = new Error("installation cancelled");
    api.npmInstallPackage.mock.mockImplementation(async () => controller.abort(reason));
    await assert.rejects(installServer({ storagePath, api, signal: controller.signal }), (error) =>
      isDeepStrictEqual(error, reason),
    );
    assert.equal(api.npmInstallPackage.mock.callCount(), 1);
    assert.equal(api.npmPackageInstalledVersion.mock.callCount(), 0);
  });

  it("refuses to report an installation without an installed CLI version", async () => {
    api.npmPackageInstalledVersion.mock.mockImplementation(() => null);
    await assert.rejects(installServer({ storagePath, api, signal }), {
      message: /no CLI version/,
    });
  });
});

describe("GraphQL patched runtime dependencies", () => {
  const cliRequire = createRequire(require.resolve("graphql-language-service-cli/package.json"));
  const serverRequire = createRequire(
    cliRequire.resolve("graphql-language-service-server/package.json"),
  );
  const configRequire = createRequire(serverRequire.resolve("graphql-config"));

  it("resolves the patched matcher from the bundled configuration loader", () => {
    assert.equal(
      configRequire("minimatch/package.json").version,
      overrides["graphql-config@^6"].minimatch,
    );
  });

  it("uses GraphQL Tools 13 or newer in configuration and both server loaders", () => {
    for (const name of [
      "graphql-config",
      "@graphql-tools/load",
      "@graphql-tools/code-file-loader",
    ]) {
      const loaderRequire = createRequire(serverRequire.resolve(name));
      const { version } = loaderRequire("@graphql-tools/utils/package.json");
      assert.ok(Number.parseInt(version, 10) >= 13, name);
    }
  });

  it("does not merge prototype-chain keys into the process's Object prototype", () => {
    const { mergeDeep } = configRequire("@graphql-tools/utils");
    try {
      const merged = mergeDeep([
        { valid: { value: 1 } },
        JSON.parse('{"constructor":{"prototype":{"ideGraphqlAuditMarker":true}}}'),
      ]);
      assert.equal(merged.valid.value, 1);
      assert.equal(Object.hasOwn(merged, "constructor"), false);
      assert.equal(Object.prototype.ideGraphqlAuditMarker, undefined);
    } finally {
      delete Object.prototype.ideGraphqlAuditMarker;
    }
  });

  it("rejects unsafe indexed source-map offsets before consuming mappings", () => {
    const { SourceMapConsumer } = serverRequire("source-map-js");
    for (const line of [-1, Infinity, NaN, 1.5, Number.MAX_SAFE_INTEGER]) {
      assert.throws(
        () =>
          new SourceMapConsumer({
            version: 3,
            sections: [
              {
                offset: { line, column: 0 },
                map: { version: 3, sources: [], names: [], mappings: "" },
              },
            ],
          }),
      );
    }
  });
});
