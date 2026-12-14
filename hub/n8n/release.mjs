// Schedule projections and managed publication depend on native behavior
// verified against these exact images. Keep the previous pin recognizable
// while managed installations are upgraded or restored from a backup.
export const n8nRepository = 'docker.n8n.io/n8nio/n8n';
export const previousN8nRelease = {
  version: '2.49.8',
  digest: 'sha256:9a83f64039070a846723cdf7d95b85db9ad1e6fadb38cad1ca12eceb04e04f33',
};
export const n8nRelease = {
  version: '2.50.9',
  digest: 'sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573',
};
export const scheduleReleases = [n8nRelease, previousN8nRelease];
export const releaseImage = ({ version, digest }) => `${n8nRepository}:${version}@${digest}`;
export const hasVerifiedScheduleVersion = version => scheduleReleases.some(release => release.version === version);
