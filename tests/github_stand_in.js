// A small stand-in for the GitHub API (repository, branches, trees, blobs, commits, refs),
// prepended to the e2e drivers (tests/tauri_e2e_driver.js, tests/tauri_android_driver.js).
// Real GitHub would need a real token and repository; this keeps every test offline and away
// from anyone's data. Its repository can be exported and loaded again, so the two-device test
// (tests/test_two_devices.py) can pass one repository between the desktop and the emulator.
// It is kept in sessionStorage, so a page reload (a lock) keeps the repository.
// `online = false` makes every request fail the way fetch fails without a network.
function fakeGithub(repository, token, saved) {
  const storageKey = "e2e-github-stand-in";
  const stored = typeof sessionStorage !== "undefined" ? JSON.parse(sessionStorage.getItem(storageKey) || "null") : null;
  const start = stored || saved;
  const objects = new Map((start?.objects || []).map(([id, item]) =>
    [id, item.kind === "tree" ? { ...item, files: new Map(item.files) } : item]));
  let head = start?.head ?? null, counter = start?.counter ?? 0;
  const sha = () => (++counter).toString(16).padStart(40, "0");
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const encode = text => btoa(Array.from(new TextEncoder().encode(text), n => String.fromCharCode(n)).join(""));
  const decode = text => new TextDecoder().decode(Uint8Array.from(atob(text), c => c.charCodeAt(0)));
  const blob = content => { const id = sha(); objects.set(id, { kind: "blob", content }); return id; };
  const tree = files => { const id = sha(); objects.set(id, { kind: "tree", files }); return id; };
  const commit = (treeId, parent, message = "Sync Hopline vault", date = new Date(Date.now() + counter * 1000).toISOString()) => {
    const id = sha();
    objects.set(id, { kind: "commit", tree: treeId, parent, message, date });
    return id;
  };
  const exported = () => ({ head, counter, objects: [...objects].map(([id, item]) =>
    [id, item.kind === "tree" ? { ...item, files: [...item.files] } : item]) });
  const keep = () => {
    if (typeof sessionStorage !== "undefined")
      sessionStorage.setItem(storageKey, JSON.stringify({ ...exported(), online: state.online }));
  };
  const state = {
    online: Boolean(start?.online), requests: [], forcePushes: 0, refUpdates: [],
    commits: () => counter, head: () => head,
    files: () => head ? [...objects.get(objects.get(head).tree).files.keys()] : [],
    export: exported,
    setOnline(value) { state.online = value; keep(); }
  };
  const real = globalThis.fetch;
  const prefix = "https://api.github.com/repos/" + repository;
  globalThis.fetch = async (url, options = {}) => {
    if (typeof url !== "string" || !url.startsWith(prefix)) return real(url, options);
    if (!state.online) throw new TypeError("Failed to fetch");
    const method = options.method || "GET";
    const path = url.slice(prefix.length);
    const body = options.body ? JSON.parse(options.body) : null;
    state.requests.push(method + " " + path.replace(/[0-9a-f]{40}/g, ":sha"));
    if (options.headers?.Authorization !== "Bearer " + token) return json(401, { message: "Bad credentials" });
    if (method === "GET" && path === "") return json(200, { private: true, default_branch: "main" });
    if (method === "GET" && (path === "/branches/main" || path === "/branches?per_page=1")) {
      if (!head) return json(409, { message: "Git Repository is empty." });
      const { tree: treeId } = objects.get(head);
      const info = { commit: { sha: head, commit: { tree: { sha: treeId } } } };
      return json(200, path === "/branches/main" ? info : [info]);
    }
    if (method === "GET" && path.startsWith("/commits?")) {
      if (!head) return json(409, { message: "Git Repository is empty." });
      const params = new URLSearchParams(path.slice("/commits?".length));
      const filterPath = params.get("path") || "";
      const perPage = Math.max(1, Math.min(100, Number(params.get("per_page") || 30)));
      const result = [];
      for (let cursor = head; cursor && result.length < perPage;) {
        const item = objects.get(cursor);
        if (!item) break;
        let include = true;
        if (filterPath) {
          const curFiles = objects.get(item.tree)?.files || new Map();
          const prevFiles = item.parent ? (objects.get(objects.get(item.parent)?.tree)?.files || new Map()) : new Map();
          include = curFiles.get(filterPath) !== prevFiles.get(filterPath);
        }
        if (include) {
          result.push({
            sha: cursor,
            commit: {
              message: item.message || "Sync Hopline vault",
              author: { name: "Hopline", date: item.date || new Date().toISOString() },
              committer: { name: "Hopline", date: item.date || new Date().toISOString() },
              tree: { sha: item.tree }
            },
            parents: item.parent ? [{ sha: item.parent }] : []
          });
        }
        cursor = item.parent;
      }
      return json(200, result);
    }
    let match = /^\/git\/trees\/([0-9a-f]{40})\?recursive=1$/.exec(path);
    if (method === "GET" && match) {
      const files = objects.get(match[1])?.files;
      if (!files) return json(404, {});
      return json(200, { sha: match[1], truncated: false, tree: [...files].map(([name, id]) =>
        ({ path: name, mode: "100644", type: "blob", sha: id, size: objects.get(id).content.length })) });
    }
    match = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(path);
    if (method === "GET" && match) {
      const item = objects.get(match[1]);
      return item ? json(200, { encoding: "base64", content: encode(item.content) }) : json(404, {});
    }
    match = /^\/contents\/(.+)$/.exec(path);
    if (method === "PUT" && match && !head) {
      const treeId = tree(new Map([[decodeURIComponent(match[1]), blob(decode(body.content))]]));
      head = commit(treeId, null, body.message || "Sync Hopline vault");
      keep();
      return json(201, { commit: { sha: head, tree: { sha: treeId } } });
    }
    if (method === "POST" && path === "/git/trees") {
      const files = new Map(objects.get(body.base_tree)?.files || []);
      for (const entry of body.tree) {
        if (entry.sha === null) files.delete(entry.path);
        else files.set(entry.path, blob(entry.content));
      }
      return json(201, { sha: tree(files) });
    }
    if (method === "POST" && path === "/git/commits") {
      return json(201, { sha: commit(body.tree, body.parents[0], body.message || "Sync Hopline vault") });
    }
    if (method === "PATCH" && path === "/git/refs/heads/main") {
      state.refUpdates.push({ sha: body.sha, force: body.force });
      if (body.force) {
        state.forcePushes++;
        return json(422, { message: "Force push is forbidden" });
      }
      if (objects.get(body.sha)?.parent !== head) return json(422, { message: "Update is not a fast forward" });
      head = body.sha;
      keep();
      return json(200, { object: { sha: head } });
    }
    return json(404, { message: "Not Found" });
  };
  return state;
}
