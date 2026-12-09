// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const dockerfile = readFileSync(
  path.join(repoRoot, "docker/Dockerfile"),
  "utf-8",
);
const entrypoint = readFileSync(
  path.join(repoRoot, "docker/entrypoint.sh"),
  "utf-8",
);

// The agent-server reads this package from disk, so no import points at it and
// a missing copy only shows up as an agent with no public skills.
describe("Docker image extensions package", () => {
  it("copies the package to the path the entrypoint exports as EXTENSIONS_PATH", () => {
    const exported = entrypoint.match(
      /^export EXTENSIONS_PATH="\$\{EXTENSIONS_PATH:-([^}]+)\}"$/m,
    )?.[1];

    expect(exported).toBe(
      "/opt/agent-canvas/node_modules/@openhands/extensions",
    );
    expect(dockerfile).toContain(
      `COPY --from=frontend-build /build/node_modules/@openhands/extensions ${exported}`,
    );
  });
});

// The image copies scripts/ one file at a time, so a new import in a script
// the entrypoint runs must come with a COPY line, or the container crashes on
// start with ERR_MODULE_NOT_FOUND (#18342).
//
// Paths here are repo paths. scripts/x.mjs lands at /opt/agent-canvas/x.mjs;
// any other repo file lands at /opt/<path> (config/features.json,
// auth/index.mjs), so `../<path>` from a script resolves the same in the repo
// and in the image. A module outside scripts/ that imports ../scripts/x.mjs
// needs /opt/scripts to point at /opt/agent-canvas.
function imageScriptGraph(): {
  scripts: Set<string>;
  modules: Set<string>;
  packages: Set<string>;
  repoFiles: Set<string>;
  importsScripts: boolean;
} {
  // Scripts under scripts/, as paths below it ("canvas-x/y.mjs").
  const scripts = new Set<string>();
  // Modules outside scripts/ that the image runs (e.g. auth/index.mjs).
  const modules = new Set<string>();
  const packages = new Set<string>();
  // Other files outside scripts/ (e.g. `config/features.json`).
  const repoFiles = new Set<string>();
  let importsScripts = false;
  const seen = new Set<string>();
  const queue = [
    ...entrypoint.matchAll(/\bnode \/opt\/agent-canvas\/([\w.-]+\.mjs)/g),
  ].map((match) => `scripts/${match[1]}`);

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const inScripts = file.startsWith("scripts/");
    if (inScripts) scripts.add(file.slice("scripts/".length));
    else modules.add(file);

    // Drop block comments so JSDoc `import("electron")` types don't count.
    const source = readFileSync(path.join(repoRoot, file), "utf-8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const specifiers = [
      ...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gm),
      ...source.matchAll(/^\s*import\s+"([^"]+)"/gm),
      ...source.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g),
    ].map((match) => match[1]);

    for (const specifier of specifiers) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        // Resolve against the importing file: auth/index.mjs importing
        // ../scripts/bind-host.mjs means scripts/bind-host.mjs.
        const resolved = path.posix.join(path.posix.dirname(file), specifier);
        if (!inScripts && resolved.startsWith("scripts/"))
          importsScripts = true;
        if (resolved.endsWith(".mjs")) queue.push(resolved);
        else if (!resolved.startsWith("scripts/")) repoFiles.add(resolved);
      } else if (!specifier.startsWith("node:")) {
        const [scope, name] = specifier.split("/");
        packages.add(scope.startsWith("@") ? `${scope}/${name}` : scope);
      }
    }
  }

  return { scripts, modules, packages, repoFiles, importsScripts };
}

describe("Docker image script imports", () => {
  const { scripts, modules, packages, repoFiles, importsScripts } =
    imageScriptGraph();

  it("finds the scripts the entrypoint runs", () => {
    expect(scripts).toContain("static-server.mjs");
    expect(scripts).toContain("runtime-services-info.mjs");
    expect(modules).toContain("auth/index.mjs");
  });

  it.each([...scripts].sort())("copies %s into /opt/agent-canvas", (script) => {
    // A script in a folder (scripts/x/) comes with its whole folder.
    const [top] = script.split("/");
    expect(dockerfile).toContain(
      `COPY scripts/${top} /opt/agent-canvas/${top}`,
    );
  });

  // A module outside scripts/ comes with its whole top-level folder, at
  // /opt/<folder>, beside /opt/agent-canvas.
  it.each([...modules].sort())("copies %s beside /opt/agent-canvas", (file) => {
    const [top] = file.split("/");
    expect(dockerfile).toContain(`COPY ${top} /opt/${top}`);
  });

  it("points /opt/scripts at /opt/agent-canvas when a module imports a script", () => {
    expect(importsScripts).toBe(true);
    expect(dockerfile).toContain("RUN ln -s /opt/agent-canvas /opt/scripts");
  });

  // A script at /opt/agent-canvas/x.mjs resolves `../<file>` to /opt/<file>.
  it.each([...repoFiles].sort())(
    "copies %s beside /opt/agent-canvas",
    (file) => {
      const [top] = file.split("/");
      const inCopiedModuleFolder = [...modules].some((m) =>
        m.startsWith(`${top}/`),
      );
      if (!inCopiedModuleFolder) {
        expect(dockerfile).toContain(`COPY ${file} /opt/${file}`);
      }
    },
  );

  it.each([...packages].sort())(
    "copies the %s package into /opt/agent-canvas/node_modules",
    (pkg) => {
      expect(dockerfile).toContain(
        `COPY --from=frontend-build /build/node_modules/${pkg} /opt/agent-canvas/node_modules/${pkg}`,
      );
    },
  );
});
