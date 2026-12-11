const fs = require("fs");
const path = require("path");
const { dependencies, overrides } = require("../package.json");
const GRAPHQL_VERSION = dependencies.graphql;
const SERVER_PACKAGE = "graphql-language-service-cli";
const SERVER_MODULE = "node_modules/graphql-language-service-cli/package.json";

const serverArgs = (rootPath) => ["server", "--method", "stream", "--configDir", rootPath];

exports.latestServerVersion = async (api, options = {}) => {
  const stable = await api.npmPackageLatestVersion(SERVER_PACKAGE, options);
  return Number.parseInt(stable, 10) >= 4
    ? stable
    : api.npmPackageLatestVersion(SERVER_PACKAGE, { ...options, tag: "rc" });
};

// A managed npm project must carry the same dependency fixes as the bundled
// project. Seed its manifest before InstallApi invokes npm; dependency overrides
// are deliberately local to each npm installation, not inherited by children.
exports.installServer = async ({ storagePath, version, api, signal = api.signal }) => {
  signal?.throwIfAborted();
  const requestedVersion = version || (await exports.latestServerVersion(api, { signal }));
  if (!(Number.parseInt(requestedVersion, 10) >= 4))
    throw new Error("Choose GraphQL Language Service CLI 4 or newer for GraphQL 17.");
  signal?.throwIfAborted();
  await fs.promises.mkdir(storagePath, { recursive: true });
  await fs.promises.writeFile(
    path.join(storagePath, "package.json"),
    `${JSON.stringify({ private: true, overrides }, null, 2)}\n`,
    { signal },
  );
  api.setServerInstallationStatus("installing");
  await api.npmInstallPackage("graphql", GRAPHQL_VERSION, storagePath, { signal });
  signal?.throwIfAborted();
  await api.npmInstallPackage(SERVER_PACKAGE, requestedVersion, storagePath, { signal });
  signal?.throwIfAborted();
  const installedVersion = api.npmPackageInstalledVersion(SERVER_PACKAGE, storagePath);
  if (!installedVersion) throw new Error("The GraphQL installation contains no CLI version.");
  return { module: SERVER_MODULE, version: installedVersion };
};

async function validateCliManifest(filename, { source, signal }) {
  if (source === "configured") return;
  let version;
  try {
    const body = await fs.promises.readFile(filename, { encoding: "utf8", signal });
    version = JSON.parse(body)?.version;
  } catch (error) {
    signal?.throwIfAborted();
    const failure = new Error(
      `Cannot read ${source} GraphQL CLI manifest ${filename}: ${error.message}`,
      {
        cause: error,
      },
    );
    if (error.code) failure.code = error.code;
    throw failure;
  }
  if (typeof version !== "string" || !(Number.parseInt(version, 10) >= 4)) {
    throw new Error(
      `The ${source} GraphQL server must use CLI 4 or newer with GraphQL 17 (${filename}).`,
    );
  }
}

exports.resolveServer = async (context, configuredPath) => {
  const { resolver, rootPath, signal } = context;
  const selection = await resolver.select({
    configuredPath,
    configuredKind: "auto",
    managed: () => {
      const install = context.getManagedServer();
      return install ? { path: install.modulePath, version: install.version } : null;
    },
    bundledPath: () => require.resolve("graphql-language-service-cli/package.json"),
    kind: "file",
    allowShellWrapper: true,
    validate: validateCliManifest,
    signal,
  });
  if (!selection) return null;
  const launch = { cwd: rootPath, transport: "stdio", signal };
  if (selection.source === "configured")
    return resolver.launch(selection, { ...launch, args: serverArgs(rootPath) });
  return resolver.nodeEntry(require.resolve("./start-server"), [rootPath, selection.path], {
    ...launch,
    ...(selection.version && { version: selection.version }),
  });
};

exports.serverArgs = serverArgs;
