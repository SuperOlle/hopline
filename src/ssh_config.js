"use strict";
// OpenSSH client config (~/.ssh/config) parser for Hopline import.
// Pure functions so unit tests can exercise Include, pattern matching, first-value-wins,
// ProxyJump chains, LocalForward forms, quoting, comments, and unsupported option warnings.

function tokenizeSshConfigLine(rawLine) {
  const tokens = [];
  let cur = "";
  let inQuotes = false;
  let seenKey = false;
  const line = String(rawLine || "");
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') inQuotes = false;
      else cur += ch;
      continue;
    }
    if (ch === "#" && !cur) break;
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (/\s/.test(ch) || (ch === "=" && (!seenKey || (tokens.length === 1 && !cur)))) {
      if (cur) {
        tokens.push(cur);
        cur = "";
        seenKey = true;
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function sshPatternMatch(pattern, text) {
  let pi = 0, ti = 0, star = -1, backtrack = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      star = pi++;
      backtrack = ti;
    } else if (star >= 0) {
      pi = star + 1;
      ti = ++backtrack;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

function sshHostListMatches(patterns, alias) {
  let positive = false;
  for (const pat of patterns) {
    if (!pat) continue;
    if (pat.startsWith("!")) {
      if (sshPatternMatch(pat.slice(1), alias)) return false;
    } else if (sshPatternMatch(pat, alias)) {
      positive = true;
    }
  }
  return positive;
}

function isConcreteHostPattern(pattern) {
  return Boolean(pattern) && !pattern.startsWith("!") && !/[*?]/.test(pattern);
}

// Parses [user@]host[:port] including bracketed IPv6 like [::1]:2222 or user@[::1]:2222.
function parseProxyJumpHop(rawSpec) {
  let spec = String(rawSpec || "").trim();
  if (!spec) return null;
  let user = "";
  const at = spec.lastIndexOf("@");
  if (at > 0) {
    user = spec.slice(0, at).trim();
    spec = spec.slice(at + 1).trim();
  }
  let host = spec, port = null;
  if (spec.startsWith("[")) {
    const close = spec.indexOf("]");
    if (close < 0) return null;
    host = spec.slice(1, close);
    const rest = spec.slice(close + 1);
    if (rest.startsWith(":")) {
      const p = Number(rest.slice(1));
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
      port = p;
    } else if (rest) {
      return null;
    }
  } else {
    const colon = spec.lastIndexOf(":");
    if (colon > 0 && spec.indexOf(":") === colon) {
      const p = Number(spec.slice(colon + 1));
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
      host = spec.slice(0, colon);
      port = p;
    }
  }
  host = host.trim();
  if (!host) return null;
  return { raw: rawSpec.trim(), user, host, port };
}

function parseHostPortPair(spec) {
  const s = String(spec || "").trim();
  if (!s) return null;
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close < 0 || s[close + 1] !== ":") return null;
    const host = s.slice(1, close).trim();
    const port = Number(s.slice(close + 2));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const colon = s.lastIndexOf(":");
  if (colon <= 0) return null;
  const host = s.slice(0, colon).trim();
  const port = Number(s.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function parseLocalForwardArgs(args) {
  if (args.length < 2) return { error: "LocalForward" };
  const bindRaw = args[0], destRaw = args[1];
  if (bindRaw.includes("/") || destRaw.includes("/")) {
    return { error: "LocalForward (Unix socket)" };
  }
  let localPort = null, bindHost = "";
  if (/^\d+$/.test(bindRaw)) {
    localPort = Number(bindRaw);
  } else if (bindRaw.startsWith(":")) {
    localPort = Number(bindRaw.slice(1));
    bindHost = "*";
  } else if (bindRaw.startsWith("*:")) {
    localPort = Number(bindRaw.slice(2));
    bindHost = "*";
  } else {
    const parsedBind = parseHostPortPair(bindRaw);
    if (!parsedBind) return { error: "LocalForward" };
    bindHost = parsedBind.host;
    localPort = parsedBind.port;
  }
  const dest = parseHostPortPair(destRaw);
  if (!dest || !Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) {
    return { error: "LocalForward" };
  }
  const warning = bindHost && !["127.0.0.1", "localhost", "::1"].includes(bindHost)
    ? "LocalForward bind address (" + bindHost + " mapped to 127.0.0.1)"
    : "";
  return {
    forward: { localPort, remoteHost: dest.host, remotePort: dest.port },
    warning
  };
}

function expandSshTokens(value, { alias = "", host = "", user = "", port = 22 } = {}) {
  return String(value || "").replace(/%([%hrp])/g, (_, code) => {
    if (code === "%") return "%";
    if (code === "h") return host || alias;
    if (code === "r") return user;
    if (code === "p") return String(port);
    return "%" + code;
  });
}

function flattenSshConfigBundle(input) {
  let rootPath = "config";
  const fileMap = new Map();
  let includesMap = {};
  let keyFiles = {};
  if (typeof input === "string") {
    fileMap.set(rootPath, input);
  } else if (input && typeof input === "object") {
    rootPath = input.rootPath || (input.files?.[0]?.path) || "config";
    for (const file of input.files || []) {
      if (file?.path != null) fileMap.set(file.path, String(file.text || ""));
    }
    includesMap = input.includes || {};
    keyFiles = input.keyFiles || {};
  }

  const statements = [];
  const maxStatements = 10000;
  let visits = 0;
  const maxVisits = 256;
  const resolveInclude = (fromPath, pattern) => {
    const key = fromPath + "::" + pattern;
    if (Array.isArray(includesMap[key])) return includesMap[key];
    if (Array.isArray(includesMap[pattern])) return includesMap[pattern];
    if (fileMap.has(pattern)) return [pattern];
    return [];
  };

  function visit(path, stack) {
    if (stack.length > 10 || stack.includes(path) || statements.length >= maxStatements || ++visits > maxVisits) return;
    const text = fileMap.get(path);
    if (typeof text !== "string") return;
    const nextStack = [...stack, path];
    for (const rawLine of text.split(/\r?\n/)) {
      if (statements.length >= maxStatements) break;
      const tokens = tokenizeSshConfigLine(rawLine);
      if (!tokens.length) continue;
      const keyword = tokens[0];
      const lower = keyword.toLowerCase();
      const args = tokens.slice(1);
      if (lower === "include") {
        for (const pattern of args) {
          for (const target of resolveInclude(path, pattern)) {
            visit(target, nextStack);
          }
        }
        continue;
      }
      statements.push({ keyword, lower, args, path });
    }
  }
  visit(rootPath, []);
  return { statements, keyFiles };
}

const supportedSshConfigOptions = new Set([
  "host", "hostname", "user", "port", "identityfile", "proxyjump", "localforward", "include"
]);

function keyFileLabel(rawPath, keyInfo) {
  if (keyInfo?.name) return keyInfo.name;
  const parts = String(rawPath || "").split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || "SSH key";
}

function parseSshConfig(input, existingConnections = [], existingIdentities = []) {
  const { statements, keyFiles } = flattenSshConfigBundle(input);
  const concreteAliases = [];
  const seenAliases = new Set();
  const globalUnsupported = new Set();

  for (const stmt of statements) {
    if (stmt.lower === "host") {
      for (const pat of stmt.args) {
        if (isConcreteHostPattern(pat) && !seenAliases.has(pat)) {
          seenAliases.add(pat);
          concreteAliases.push(pat);
        }
      }
    } else if (stmt.lower === "match") {
      globalUnsupported.add("Match");
    } else if (!supportedSshConfigOptions.has(stmt.lower)) {
      globalUnsupported.add(stmt.keyword);
    }
  }

  const byAlias = new Map();
  for (const alias of concreteAliases) {
    let active = true;
    const cfg = {
      alias,
      hostName: null,
      user: null,
      port: null,
      identityFiles: [],
      proxyJump: null,
      forwards: [],
      warnings: new Set()
    };
    const seenLocalPorts = new Set();

    for (const stmt of statements) {
      if (stmt.lower === "host") {
        active = sshHostListMatches(stmt.args, alias);
        continue;
      }
      if (stmt.lower === "match") {
        active = false;
        cfg.warnings.add("Match");
        continue;
      }
      if (!active) continue;

      if (stmt.lower === "hostname" && cfg.hostName === null && stmt.args[0]) {
        cfg.hostName = expandSshTokens(stmt.args[0], { alias });
      } else if (stmt.lower === "user" && cfg.user === null && stmt.args[0]) {
        cfg.user = stmt.args[0];
      } else if (stmt.lower === "port" && cfg.port === null && stmt.args[0]) {
        const p = Number(stmt.args[0]);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) cfg.port = p;
        else cfg.warnings.add("Port");
      } else if (stmt.lower === "identityfile" && stmt.args[0]) {
        const raw = stmt.args[0];
        if (!cfg.identityFiles.includes(raw)) cfg.identityFiles.push(raw);
      } else if (stmt.lower === "proxyjump" && cfg.proxyJump === null && stmt.args.length) {
        cfg.proxyJump = stmt.args.join(",");
      } else if (stmt.lower === "localforward") {
        const parsed = parseLocalForwardArgs(stmt.args);
        if (parsed.error) {
          cfg.warnings.add(parsed.error);
        } else if (cfg.forwards.length < 16 && !seenLocalPorts.has(parsed.forward.localPort)) {
          seenLocalPorts.add(parsed.forward.localPort);
          cfg.forwards.push(parsed.forward);
          if (parsed.warning) cfg.warnings.add(parsed.warning);
        }
      } else if (!supportedSshConfigOptions.has(stmt.lower)) {
        cfg.warnings.add(stmt.keyword);
      }
    }

    const resolvedHost = (cfg.hostName || alias).trim();
    const resolvedPort = cfg.port || 22;
    const resolvedUser = (cfg.user || "").trim();
    const expandedKeys = cfg.identityFiles.map(raw => {
      const expanded = expandSshTokens(raw, { alias, host: resolvedHost, user: resolvedUser, port: resolvedPort });
      const info = keyFiles[raw] || keyFiles[expanded] || null;
      return { raw, expanded, info, label: keyFileLabel(expanded, info) };
    });
    // Prefer the first existing key file on desktop; otherwise keep the first declared IdentityFile.
    const primaryKey = expandedKeys.find(k => k.info?.exists) || expandedKeys[0] || null;

    byAlias.set(alias, {
      alias,
      name: alias.slice(0, 90),
      host: resolvedHost,
      port: resolvedPort,
      user: resolvedUser,
      identityFile: primaryKey,
      proxyJumpRaw: cfg.proxyJump,
      jumpRefs: [],
      forwards: cfg.forwards,
      warnings: [...cfg.warnings].sort(),
      isJumpTarget: false
    });
  }

  // Resolve ProxyJump chains (max 4 hops). Any jump target not already a concrete host becomes a
  // synthetic jump-target connection so the imported jump chain works out of the box.
  const syntheticTargets = new Map();
  const resolveTarget = (spec, visited) => {
    if (byAlias.has(spec)) {
      const target = byAlias.get(spec);
      if (visited.has(spec)) return [];
      const nextVisited = new Set(visited);
      nextVisited.add(spec);
      // If the referenced host itself has ProxyJump, flatten so every hop in Hopline is direct
      // (Hopline requires each hop connection in jumpHostIds to connect directly).
      if (target.proxyJumpRaw && target.proxyJumpRaw.toLowerCase() !== "none") {
        const sub = [];
        for (const part of target.proxyJumpRaw.split(",").map(s => s.trim()).filter(Boolean)) {
          sub.push(...resolveTarget(part, nextVisited));
        }
        const hopKey = target.alias + " (hop)";
        if (!syntheticTargets.has(hopKey)) {
          syntheticTargets.set(hopKey, {
            alias: hopKey,
            name: hopKey.slice(0, 90),
            host: target.host,
            port: target.port,
            user: target.user,
            identityFile: target.identityFile,
            proxyJumpRaw: null,
            jumpRefs: [],
            forwards: [],
            warnings: [],
            isJumpTarget: true
          });
        }
        return [...sub, hopKey];
      }
      return [target.alias];
    }
    const parsed = parseProxyJumpHop(spec);
    if (!parsed) return [];
    const synthKey = (parsed.user ? parsed.user + "@" : "") + parsed.host + (parsed.port && parsed.port !== 22 ? ":" + parsed.port : "");
    if (!syntheticTargets.has(synthKey)) {
      syntheticTargets.set(synthKey, {
        alias: synthKey,
        name: synthKey.slice(0, 90),
        host: parsed.host,
        port: parsed.port || 22,
        user: parsed.user || "",
        identityFile: null,
        proxyJumpRaw: null,
        jumpRefs: [],
        forwards: [],
        warnings: [],
        isJumpTarget: true
      });
    }
    return [synthKey];
  };

  for (const item of byAlias.values()) {
    if (!item.proxyJumpRaw || item.proxyJumpRaw.toLowerCase() === "none") continue;
    const chain = [];
    for (const part of item.proxyJumpRaw.split(",").map(s => s.trim()).filter(Boolean)) {
      const hops = resolveTarget(part, new Set([item.alias]));
      if (!hops.length) item.warnings.push("ProxyJump (" + part + ")");
      else chain.push(...hops);
    }
    const deduped = [...new Set(chain)].filter(ref => ref !== item.alias);
    if (deduped.length > 4) {
      item.warnings.push("ProxyJump (more than 4 hops)");
    }
    item.jumpRefs = deduped.slice(0, 4);
  }

  // Index existing connections by host+port+user (resolving linked identity user as well).
  const idUserById = new Map((existingIdentities || []).map(id => [id.id, (id.user || "").trim()]));
  const existingKeys = new Set();
  for (const row of existingConnections || []) {
    const rowUser = (row.user || idUserById.get(row.identityId) || "").trim();
    existingKeys.add(row.host.toLowerCase() + ":" + (row.port || 22) + ":" + rowUser);
  }

  const allEntries = [...byAlias.values(), ...syntheticTargets.values()].map(entry => {
    const key = entry.host.toLowerCase() + ":" + entry.port + ":" + entry.user;
    const alreadyInVault = existingKeys.has(key);
    let valid = true, invalidReason = "";
    try {
      if (typeof profile === "function") {
        profile({
          id: "00000000-0000-4000-8000-000000000000",
          name: entry.name, host: entry.host, user: entry.user, port: entry.port,
          ...(entry.forwards.length ? { forwards: entry.forwards } : {})
        });
      }
    } catch (error) {
      valid = false;
      invalidReason = error.message;
    }
    return {
      ...entry,
      alreadyInVault,
      valid,
      invalidReason,
      selected: valid && !alreadyInVault
    };
  });

  // Collect all unsupported option names across all entries & global blocks.
  const unsupportedOptions = [...new Set([
    ...globalUnsupported,
    ...allEntries.flatMap(e => e.warnings)
  ])].sort();

  return { entries: allEntries, unsupportedOptions };
}

if (typeof module !== "undefined") module.exports = {
  tokenizeSshConfigLine, sshPatternMatch, sshHostListMatches, isConcreteHostPattern,
  parseProxyJumpHop, parseLocalForwardArgs, parseSshConfig
};
