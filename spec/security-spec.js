const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("module");
const { installServer, latestServerVersion } = require("../lib/server");
const { dependencies, overrides } = require("../package.json");

it("keeps the legacy CLI fixture on the adapter's managed dependency policy", () => {
  const fixture = require("./fixtures/legacy-cli/package.json");
  expect(fixture.dependencies.graphql).toBe(dependencies.graphql);
  expect(fixture.overrides).toEqual(overrides);
});

it("declares the managed installer only when IDE can enforce its npm policy", () => {
  const { consumeIde } = require("../lib/main");
  const { installServer: currentInstallServer } = require("../lib/server");
  const { overrides: currentOverrides } = require("../package.json");
  const registerAdapter = jasmine.createSpy("registerAdapter");

  consumeIde({ registerAdapter });
  const bundled = registerAdapter.calls.mostRecent().args[0];
  expect(bundled.bundledServer).toBe(true);
  expect(bundled.installServer).toBeUndefined();
  expect(bundled.resolveServer).toEqual(jasmine.any(Function));

  consumeIde({ registerAdapter, supportsInstallServerNpmOverrides: true });
  const managed = registerAdapter.calls.mostRecent().args[0];
  expect(managed.installServer).toBe(currentInstallServer);
  expect(managed.installServerNpmOverrides).toBe(currentOverrides);
  expect(managed.installServerNpmOverrides["graphql-config@^6"].minimatch).toBe("11.0.26");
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
      npmPackageLatestVersion: jasmine
        .createSpy("latest")
        .and.callFake(async (_name, options) => (options?.tag === "rc" ? "4.0.0-rc.2" : "3.5.0")),
      npmPackageInstalledVersion: jasmine.createSpy("installed").and.returnValue("4.0.0-rc.2"),
      npmInstallPackage: jasmine.createSpy("install").and.callFake(async () => {
        const manifest = JSON.parse(
          fs.readFileSync(path.join(storagePath, "package.json"), "utf8"),
        );
        expect(manifest.private).toBe(true);
        expect(manifest.overrides).toEqual(overrides);
      }),
      setServerInstallationStatus: jasmine.createSpy("status"),
    };
  });

  afterEach(() => fs.rmSync(storagePath, { recursive: true, force: true }));

  it("uses the staged dependency fixes to install the runtime and requested official CLI", async () => {
    const result = await installServer({ storagePath, version: "4.0.0-rc.2", api, signal });
    expect(api.npmPackageLatestVersion).not.toHaveBeenCalled();
    expect(api.npmInstallPackage.calls.allArgs()).toEqual([
      ["graphql", "17.1.0", storagePath, { signal }],
      ["graphql-language-service-cli", "4.0.0-rc.2", storagePath, { signal }],
    ]);
    expect(result).toEqual({
      module: "node_modules/graphql-language-service-cli/package.json",
      version: "4.0.0-rc.2",
    });
  });

  it("discovers the latest official CLI and records its installed version", async () => {
    api.npmPackageInstalledVersion.and.returnValue("4.0.0-rc.2");
    const result = await installServer({ storagePath, api, signal });
    expect(api.npmPackageLatestVersion).toHaveBeenCalledWith("graphql-language-service-cli", {
      signal,
    });
    expect(api.npmPackageLatestVersion).toHaveBeenCalledWith("graphql-language-service-cli", {
      signal,
      tag: "rc",
    });
    expect(result.version).toBe("4.0.0-rc.2");
    expect(await latestServerVersion(api)).toBe("4.0.0-rc.2");
  });

  it("uses a compatible stable release once it supersedes the release candidate", async () => {
    api.npmPackageLatestVersion.and.resolveTo("4.0.0");
    expect(await latestServerVersion(api)).toBe("4.0.0");
    expect(api.npmPackageLatestVersion).toHaveBeenCalledOnceWith(
      "graphql-language-service-cli",
      {},
    );
  });

  it("refuses a managed server whose peer contract does not support GraphQL 17", async () => {
    await expectAsync(
      installServer({ storagePath, version: "3.5.0", api, signal }),
    ).toBeRejectedWithError(/CLI 4/);
    expect(api.npmInstallPackage).not.toHaveBeenCalled();
  });

  it("cancels before installing the CLI when the runtime installation is interrupted", async () => {
    const controller = new AbortController();
    const reason = new Error("installation cancelled");
    api.npmInstallPackage.and.callFake(async () => controller.abort(reason));
    await expectAsync(
      installServer({ storagePath, api, signal: controller.signal }),
    ).toBeRejectedWith(reason);
    expect(api.npmInstallPackage).toHaveBeenCalledTimes(1);
    expect(api.npmPackageInstalledVersion).not.toHaveBeenCalled();
  });

  it("refuses to report an installation without an installed CLI version", async () => {
    api.npmPackageInstalledVersion.and.returnValue(null);
    await expectAsync(installServer({ storagePath, api, signal })).toBeRejectedWithError(
      /no CLI version/,
    );
  });
});

describe("GraphQL patched runtime dependencies", () => {
  const cliRequire = createRequire(require.resolve("graphql-language-service-cli/package.json"));
  const serverRequire = createRequire(
    cliRequire.resolve("graphql-language-service-server/package.json"),
  );
  const configRequire = createRequire(serverRequire.resolve("graphql-config"));

  it("resolves the patched matcher from the bundled configuration loader", () => {
    expect(configRequire("minimatch/package.json").version).toBe(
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
      expect(Number.parseInt(version, 10)).withContext(name).toBeGreaterThanOrEqual(13);
    }
  });

  it("does not merge prototype-chain keys into the process's Object prototype", () => {
    const { mergeDeep } = configRequire("@graphql-tools/utils");
    try {
      const merged = mergeDeep([
        { valid: { value: 1 } },
        JSON.parse('{"constructor":{"prototype":{"ideGraphqlAuditMarker":true}}}'),
      ]);
      expect(merged.valid.value).toBe(1);
      expect(Object.hasOwn(merged, "constructor")).toBe(false);
      expect(Object.prototype.ideGraphqlAuditMarker).toBeUndefined();
    } finally {
      delete Object.prototype.ideGraphqlAuditMarker;
    }
  });

  it("rejects unsafe indexed source-map offsets before consuming mappings", () => {
    const { SourceMapConsumer } = serverRequire("source-map-js");
    for (const line of [-1, Infinity, NaN, 1.5, Number.MAX_SAFE_INTEGER]) {
      expect(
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
      ).toThrow();
    }
  });
});
