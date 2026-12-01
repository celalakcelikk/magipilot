// `node:url` with Windows file URLs, for `npm run test:win32paths` (docs/plans/phase-5-windows.md
// T8): `file:///C:/x` is `C:\x` and `file://host/x` is `\\host\x`, as on Windows. Imported
// through the bare `url`, which the alias does not touch.
import nodeUrl from 'url';

export const fileURLToPath = (url: string | URL): string =>
  nodeUrl.fileURLToPath(url, { windows: true });
export const pathToFileURL = (path: string): URL => nodeUrl.pathToFileURL(path, { windows: true });
export const { URL, URLSearchParams, domainToASCII, domainToUnicode, format, urlToHttpOptions } =
  nodeUrl;
export default { ...nodeUrl, fileURLToPath, pathToFileURL };
