const text = description => ({type: "string", description});
const list = (description, items = {}) => ({type: "array", description, items});
const object = (description, properties = {}) => ({type: "object", description, properties});
const map = (description, additionalProperties) => ({type: "object", description, additionalProperties});

const composeService = object("Configuration for one container service.", {
  image: text("Container image to run, optionally with a tag."),
  build: {type: ["string", "object"], description: "Directory or settings for building this image."},
  ports: list("Ports to publish from the container."),
  volumes: list("Files, folders, and volumes to mount inside the container."),
  environment: {type: ["object", "array"], description: "Environment variables passed to the container."},
  depends_on: {type: ["array", "object"], description: "Other services to start before this one."},
  restart: text("When Docker should restart this service."),
  networks: {type: ["array", "object"], description: "Networks this service joins."}
});

export const schemas = {
  nodePackage: object("Node.js package metadata.", {
    name: text("Name of this package."),
    version: text("Package version, usually in major.minor.patch format."),
    description: text("Short summary of the package."),
    scripts: map("Commands that can be run with npm run.", text("Command to run.")),
    dependencies: map("Packages needed when this package runs.", text("Allowed version or package location.")),
    devDependencies: map("Packages needed for development or testing.", text("Allowed version or package location.")),
    peerDependencies: map("Packages expected from the project that installs this package.", text("Allowed version range.")),
    private: {type: "boolean", description: "Prevent this package from being published when true."},
    main: text("Default entry point when another project imports this package."),
    type: {enum: ["commonjs", "module"], description: "How Node.js interprets .js files in this package."},
    workspaces: {type: ["array", "object"], description: "Local package folders managed from this project."},
    license: text("License identifier, such as MIT.")
  }),
  compose: object("Docker Compose application.", {
    name: text("Name Docker uses for the Compose project."),
    version: text("Older Compose file version declaration. Modern Compose files can omit it."),
    services: map("Containers that make up this application.", composeService),
    volumes: object("Named volumes shared by services."),
    networks: object("Networks shared by services."),
    configs: object("Configuration files shared by services."),
    secrets: object("Secret files shared by services.")
  }),
  workflow: {
    ...object("GitHub Actions workflow.", {
      name: text("Name shown for this workflow in GitHub Actions."),
      "on": {type: ["string", "array", "object"], description: "Events that trigger this workflow."},
      jobs: {...map("Jobs that run in this workflow.", object("One workflow job.", {
        name: text("Name shown for this job."),
        "runs-on": {type: ["string", "array", "object"], description: "Runner that executes this job."},
        steps: list("Actions and commands to run in order.", object("One step.", {
          name: text("Name shown for this step."),
          uses: text("Action to run, including its version or reference."),
          run: text("Shell command to run."),
          with: object("Inputs passed to the action.")
        })),
        needs: {type: ["string", "array"], description: "Jobs that have to finish before this job starts."},
        uses: text("Reusable workflow called by this job.")
      })), minProperties: 1},
      env: object("Environment variables available to jobs."),
      permissions: {type: ["string", "object"], description: "Repository permissions granted to jobs."}
    }),
    required: ["on", "jobs"]
  },
  pyproject: object("Python project configuration.", {
    "build-system": object("Requirements and backend used to build the project.", {
      requires: list("Packages required to build the project.", text("Build dependency.")),
      "build-backend": text("Python module responsible for building the project.")
    }),
    project: object("Metadata used to publish the Python package.", {
      name: text("Distribution name for this project."),
      version: text("Version of this project."),
      dependencies: list("Packages required by this project.", text("Python dependency requirement."))
    }),
    tool: object("Configuration for development tools.")
  })
};

export function schemaName(path, language) {
  if (language === "JSON" && /(?:^|\/)package\.json$/i.test(path)) return "nodePackage";
  if (language === "YAML" && /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/i.test(path)) return "compose";
  if (language === "YAML" && /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(path)) return "workflow";
  if (language === "TOML" && /(?:^|\/)pyproject\.toml$/i.test(path)) return "pyproject";
  return null;
}

export function schemaAt(schema, path) {
  for (const key of path) {
    if (!schema) break;
    schema = typeof key === "number" ? schema.items :
      Object.hasOwn(schema.properties || {}, key) ? schema.properties[key] : schema.additionalProperties;
  }
  return schema;
}
