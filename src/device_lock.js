"use strict";

const passwordRecoveryWarning = "If you forget the master password, you will lose access to the vault on this device. " +
  "You can restore synced data from GitHub with your vault key, or restore from an encrypted backup.";
let deviceProtection, deviceLockTimer, lastDeviceActivity, deviceLocking = false;
let deviceProtectionChanging = false;
let deviceKeyGeneration = 0;
const rotationDescription = "Hopline creates a new device key and re-encrypts this device's vault, identity sign-in details, " +
  "saved GitHub tokens and vault keys, MCP token and trusted host keys. Your vault stays as it is if anything fails. " +
  "GitHub vaults and backup files are not affected.";

function deviceProtectionLabel(record) {
  if (record.protection === "password") return "Master password";
  if (record.protection === "both") return "Keyring + master password";
  return platform.secureStore.label;
}

function renderDeviceProtection() {
  const hasPassword = hasDevicePassword(deviceProtection);
  $("device-key-status").textContent = deviceProtectionLabel(deviceProtection);
  $("master-enable").hidden = hasPassword;
  $("master-change").hidden = !hasPassword;
  $("master-disable").hidden = !hasPassword || !platform.capabilities.secureStore;
  $("lock-device").hidden = !hasPassword;
}

function deviceKeyDialog(mode, action, { allowFallback = false, firstError = "", cancellable = false } = {}) {
  const dialog = $("device-key-dialog"), form = $("device-key-form");
  const current = $("master-current"), password = $("master-new"), confirm = $("master-confirm"), idle = $("master-idle");
  const submit = $("device-key-submit"), cancel = $("device-key-cancel"), fallback = $("device-key-fallback");
  const setup = mode === "setup", unlock = mode === "unlock", retry = mode === "retry";
  const addsPassword = setup || mode === "enable" || mode === "change";
  const rotate = mode === "rotate";
  const needsCurrent = unlock || mode === "change" || mode === "disable" || (rotate && hasDevicePassword(deviceProtection));
  $("master-current-field").hidden = !(current.required = needsCurrent);
  password.required = setup || mode === "enable";
  $("master-new-field").hidden = !addsPassword;
  $("master-confirm-field").hidden = !addsPassword;
  $("master-idle-field").hidden = !(idle.required = addsPassword);
  current.value = password.value = confirm.value = "";
  idle.value = deviceProtection?.idleMinutes ?? defaultDeviceIdleMinutes;
  $("device-key-dialog-title").textContent = ({
    setup: "Protect your device vault", unlock: "Unlock Hopline", retry: "Open the device vault",
    enable: "Enable master password", change: "Change password or lock time", disable: "Disable master password",
    rotate: "Rotate device key"
  })[mode];
  $("device-key-description").textContent = setup
    ? "System key storage is unavailable. Set a master password to open your device vault. " + passwordRecoveryWarning
    : mode === "enable" ? passwordRecoveryWarning
      : mode === "change" ? "Leave the new password fields empty to change only the lock time."
        : mode === "disable" ? "Hopline will use " + platform.secureStore.label + " to protect the device key."
          : rotate ? rotationDescription : "";
  submit.textContent = unlock ? "Unlock" : retry ? "Try again" : rotate ? "Rotate key" : "Save";
  cancel.hidden = !cancellable && (setup || unlock || retry);
  fallback.hidden = !allowFallback;
  signal("device-key-error", firstError, "error");

  return new Promise(resolve => {
    let running = false;
    const finish = value => {
      current.value = password.value = confirm.value = "";
      dialog.oncancel = null;
      dialog.close();
      resolve(value);
    };
    dialog.oncancel = event => {
      event.preventDefault();
      if (!cancel.hidden && !running) finish(false);
    };
    cancel.onclick = () => { if (!running) finish(false); };
    fallback.onclick = () => { if (!running) finish("fallback"); };
    form.onsubmit = async event => {
      event.preventDefault();
      if (running) return;
      running = submit.disabled = true;
      signal("device-key-error", "");
      try {
        if (addsPassword && password.value !== confirm.value) throw Error("The new passwords do not match.");
        if (password.value && password.value.length < 12) throw Error("Choose at least 12 characters.");
        await action(current.value, password.value, addsPassword ? deviceIdleMinutes(Number(idle.value)) : undefined);
        finish(true);
      } catch (error) {
        current.value = password.value = confirm.value = "";
        signal("device-key-error", error.message, "error");
        (needsCurrent ? current : addsPassword ? password : submit).focus();
      } finally { running = submit.disabled = false; }
    };
    const firstFocus = needsCurrent ? current : addsPassword ? password : submit;
    if (typeof openDialog === "function") openDialog(dialog, firstFocus);
    else { dialog.showModal(); firstFocus.focus(); }
  });
}

// Returns the master password used to unlock, if any, so a pending one-time key
// rotation can rewrap the new key the same way. Callers must not keep it.
async function startDeviceProtection(verifyVault) {
  const { wrapped } = await credentialRecords();
  let usedPassword = "";
  const open = options => unlockDeviceKey(platform, options, verifyVault);
  const unlock = async password => {
    deviceProtection = await open({ password });
    usedPassword = password;
  };
  const setUpPassword = () => deviceKeyDialog("setup", async (_, password, idleMinutes) => {
    deviceProtection = await open({ usePlatform: false, password, idleMinutes });
    usedPassword = password;
  });
  if (hasDevicePassword(wrapped)) {
    await deviceKeyDialog("unlock", unlock);
    return usedPassword;
  }
  const openPlatform = async () => {
    if (!wrapped && !await platform.secureStore.available()) throw Error("System key storage is unavailable.");
    deviceProtection = await open({ usePlatform: true });
  };
  if (!wrapped && !await platform.secureStore.available().catch(() => false)) {
    await setUpPassword();
    return usedPassword;
  }
  try { await openPlatform(); }
  catch (error) {
    // An existing platform-protected key still needs that platform store.
    const result = await deviceKeyDialog("retry", openPlatform, { allowFallback: !wrapped, firstError: error.message });
    if (result === "fallback") await setUpPassword();
  }
  return usedPassword;
}

// Re-encrypt device data with a new key inside the vault write queue, then reload the
// vault so in-memory rows point at the new files.
function runDeviceKeyRotation(password) {
  const rotation = deviceVaultWrites.then(async () => {
    deviceProtection = await rotateDeviceKey(platform, deviceProtection, password);
    deviceKeyGeneration++;
    deviceVaultFiles = new Map();
    data = await loadDeviceVault(data);
  });
  deviceVaultWrites = rotation.catch(() => {});
  return rotation;
}

async function rotateDeviceKeyFromSettings() {
  if (deviceProtectionChanging || deviceLocking) return;
  if (busy || vaultSwitching || syncRunning || syncApplying) {
    signal("device-key-rotation-status", "Wait for sync to finish before rotating the device key.", "error");
    return;
  }
  deviceProtectionChanging = true;
  signal("device-key-rotation-status", "");
  try {
    const rotated = await deviceKeyDialog("rotate", async current => {
      if (typeof syncChain !== "undefined") await syncChain;
      if (busy || vaultSwitching || syncRunning || syncApplying) {
        throw Error("Wait for sync to finish before rotating the device key.");
      }
      busy = true;
      try { await runDeviceKeyRotation(current); }
      finally { busy = false; }
    });
    if (rotated) {
      signal("device-key-rotation-status", "The device key was rotated. Your data was re-encrypted with the new key.");
      await updateSyncWarnings();
      render();
    }
  } finally { deviceProtectionChanging = false; }
  renderDeviceProtection();
  noteDeviceActivity();
}

async function changeDeviceProtection(mode) {
  if (deviceProtectionChanging || deviceLocking) return;
  deviceProtectionChanging = true;
  try {
    await deviceKeyDialog(mode, async (current, password, idleMinutes) => {
      const wasPlatformProtected = deviceProtection.protection !== "password";
      const available = await platform.secureStore.available();
      const usePlatform = mode === "disable" || wasPlatformProtected || available;
      if (mode === "disable" && !available)
        throw Error("System key storage is unavailable. Your master password is still required.");
      deviceProtection = await updateDeviceProtection(platform, deviceProtection, current, {
        usePlatform, password: mode === "disable" ? "" : password || current, idleMinutes
      });
    });
    renderDeviceProtection();
  } finally { deviceProtectionChanging = false; }
  noteDeviceActivity();
}

function checkDeviceIdle() {
  clearTimeout(deviceLockTimer);
  if (!hasDevicePassword(deviceProtection) || deviceLocking) return;
  const remaining = deviceProtection.idleMinutes * 60000 - (Date.now() - lastDeviceActivity);
  if (remaining <= 0 && !deviceProtectionChanging) void lockDevice();
  else deviceLockTimer = setTimeout(checkDeviceIdle, remaining > 0 ? remaining : 1000);
}

function noteDeviceActivity() {
  lastDeviceActivity = Date.now();
  checkDeviceIdle();
}

async function ensureVaultUnlocked() {
  if (identityStorageKey) return true;
  const { wrapped } = await credentialRecords();
  if (hasDevicePassword(wrapped)) {
    const unlocked = await deviceKeyDialog("unlock", async password => {
      deviceProtection = await unlockDeviceKey(platform, { password });
    }, { cancellable: true });
    if (unlocked) noteDeviceActivity();
    return Boolean(unlocked && identityStorageKey);
  }
  try {
    deviceProtection = await unlockDeviceKey(platform, { usePlatform: true });
    noteDeviceActivity();
    return Boolean(identityStorageKey);
  } catch {
    return false;
  }
}

async function lockDevice() {
  if (!hasDevicePassword(deviceProtection) || deviceLocking) return;
  deviceLocking = true;
  clearTimeout(deviceLockTimer);
  identityStorageKey = undefined;
  if (typeof cachedMetaSalt !== "undefined") cachedMetaSalt = null;
  const shell = document.querySelector(".shell");
  shell.inert = shell.hidden = true;
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  for (const session of terminalSessions) session.dispose();
  fileSession?.dispose();
  try {
    if (platform.capabilities.mcp) await stopMcp();
  } finally {
    await platform.restart(true);
  }
}

$("master-enable").onclick = () => void changeDeviceProtection("enable");
$("master-change").onclick = () => void changeDeviceProtection("change");
$("master-disable").onclick = () => void changeDeviceProtection("disable");
$("lock-device").onclick = () => void lockDevice();
$("rotate-device-key").onclick = () => void rotateDeviceKeyFromSettings();
for (const event of ["pointerdown", "keydown", "wheel"])
  window.addEventListener(event, noteDeviceActivity, { passive: true });
document.addEventListener("visibilitychange", checkDeviceIdle);
