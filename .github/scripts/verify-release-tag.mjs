import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync("packaging/pi-subagent/manifest.json", "utf8"));
if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) {
  throw new Error(`npm releases require a stable semver version, got ${manifest.version}`);
}
const expectedTag = `v${manifest.version}`;
if (process.env.RELEASE_TAG !== expectedTag) {
  throw new Error(`Release tag ${process.env.RELEASE_TAG} does not match package version ${expectedTag}`);
}
