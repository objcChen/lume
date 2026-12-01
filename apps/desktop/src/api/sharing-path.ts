const id = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const username = "[a-z0-9][a-z0-9_-]{2,31}";
const share = `/${id}`;
const entry = `${share}/entries/[a-zA-Z0-9_-]{1,255}`;
const read = new RegExp(
  `^(?:|/identity/${username}|${entry}(?:/updates\\?after=\\d{1,16})?)(?![\\s\\S])`
);
const write = new RegExp(
  `^(?:/identity|${share}(?:/members/${username})?|${entry}(?:/editing|/updates/${id})?)(?![\\s\\S])`
);

export function isSharingRequest(method: string, path: string) {
  return method === "GET"
    ? read.test(path)
    : method === "PUT" && write.test(path);
}
