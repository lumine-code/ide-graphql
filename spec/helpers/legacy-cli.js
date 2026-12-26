const path = require("path");

module.exports = () => {
  const directory =
    process.env.LUMINE_TEST_GRAPHQL_MANAGED_PATH ||
    path.join(__dirname, "..", "fixtures", "legacy-cli");
  return path.join(directory, "node_modules", "graphql-language-service-cli", "package.json");
};
