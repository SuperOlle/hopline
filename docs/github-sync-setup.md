# Set up GitHub sync

This guide gets Hopline syncing your connections, identities and snippets through a private GitHub repository that you own. It takes about ten minutes. You do it once. Each extra device takes about two minutes.

You need:

- A free GitHub account. [Create one at github.com](https://github.com/signup) if you don't have one.
- Hopline installed on your computer. See [Download and install](../README.md#download-and-install).
- A password manager. You will save one secret in it (the vault key).

**What you will make**

| Piece | What it is | Where it lives |
| --- | --- | --- |
| **Private repository** | An empty GitHub repository that holds your encrypted vault. | GitHub |
| **Access token** | A password that lets Hopline read and write that one repository. | GitHub creates it. Hopline stores a copy encrypted on each device. |
| **Vault key** | The key that encrypts your vault. Hopline creates it. | Your password manager, plus encrypted on each device. |

> [!IMPORTANT]
> The vault key is the only way to open your vault on a new device. Hopline cannot recover it for you, and neither can GitHub. Save it in your password manager before you continue.

**Contents**

1. [Create a private repository](#1-create-a-private-repository)
2. [Create an access token](#2-create-an-access-token)
3. [Connect Hopline](#3-connect-hopline)
4. [Add your connections to the vault](#4-add-your-connections-to-the-vault)
5. [Add a second device or your phone](#5-add-a-second-device-or-your-phone)
6. [Keep it working: renew, revoke, move](#6-keep-it-working-renew-revoke-move)
7. [Troubleshooting](#7-troubleshooting)

---

## 1. Create a private repository

You do this in your browser, on GitHub.

1. Open **[github.com/new](https://github.com/new)**. (You can also click **+** in the top-right corner of any GitHub page, then **New repository**.)
2. **Owner:** keep your own account.
3. **Repository name:** type `hopline-vault`. Any name works. Note the name, because you type it into Hopline later.
4. **Visibility:** choose **Private**.
5. Leave **Add README**, **Add .gitignore** and **Add license** off. Hopline works with an empty repository.
6. Click **Create repository**.

Your repository address is now `github.com/<your-username>/hopline-vault`. In Hopline you write it as `<your-username>/hopline-vault`.

> [!WARNING]
> Hopline refuses to sync with a public repository. If you see **Choose a private repository to sync the vault.**, change the repository's visibility to **Private** in its GitHub settings.

---

## 2. Create an access token

Still on GitHub. You will make a *fine-grained* token. It can reach only the repository you choose, and only for the permission you choose.

**Shortcut:** this link opens the token form with the name, expiry and the Contents permission already filled in. You still choose the repository in step 6 below.

[https://github.com/settings/personal-access-tokens/new?name=Hopline+sync&description=Hopline+vault+sync&contents=write&expires_in=365](https://github.com/settings/personal-access-tokens/new?name=Hopline+sync&description=Hopline+vault+sync&contents=write&expires_in=365)

**Or go there by hand:** click your profile picture (top right) → **Settings** → **Developer settings** (left sidebar, at the bottom) → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**. The form has the same fields as below.

Fill in the form like this:

1. **Token name:** `Hopline sync` (or `Hopline laptop` if you plan one token per device).
2. **Expiration:** choose a date about one year ahead. See [Which expiration to pick](#which-expiration-to-pick).
3. **Description:** optional. For example, "Syncs my Hopline vault."
4. **Resource owner:** choose the account that owns the repository. For a repository you made in step 1, that is you.
5. **Repository access:** choose **Only select repositories**.
6. In the **Select repositories** drop-down, choose `hopline-vault`.
7. **Permissions → Repository permissions:** find **Contents** and set its access to **Read and write**. If GitHub shows an **Add permissions** button, use it to add **Contents**.
   - **Metadata: Read-only** appears on its own and stays on. Hopline needs it to look up the repository.
   - Leave every other permission off.
8. Click **Generate token**.
9. GitHub shows the token once. It starts with `github_pat_`. Click the copy icon next to it.

> [!WARNING]
> GitHub shows the token only once. Keep the page open until you have pasted the token into Hopline in the next step. If you lose it, delete the token and make a new one. See [Renew an expired token](#renew-an-expired-token).

> [!TIP]
> If the repository belongs to an organisation, the organisation may require an owner to approve fine-grained tokens. Until it is approved, the token can read public data only. A repository in your own account needs no approval.

### Which expiration to pick

When a token expires, sync stops on every device that uses it until you paste a new one. A longer lifetime means fewer interruptions. A shorter lifetime limits the damage if a token leaks. One year is a good middle path. Add a calendar reminder a week before the date.

GitHub allows tokens with no expiry, but its own advice is to set one, and an organisation can forbid no-expiry tokens.

---

## 3. Connect Hopline

Open Hopline. On a fresh install, it opens the **Set up Hopline** wizard by itself. Later, open it again from the **Vault** page with the **Setup wizard** button.

> [!NOTE]
> If Hopline asks you to set a master password first, do that. It appears on computers without a system keyring, and it protects the key that Hopline keeps on this device.

The wizard has three steps and a header line that says "Step 1 of 3".

### Step 1 of 3: Choose a private repository

<img src="images/wizard-1-repository.png" alt="Hopline setup wizard, step 1 of 3, 'Choose a private repository', with the repository field filled in as you/hopline-vault" width="760">

1. In **Repository**, type `<your-username>/hopline-vault`. You can also paste the full address, `https://github.com/<your-username>/hopline-vault`.
2. Click **Continue**.

### Step 2 of 3: Create a GitHub access token

<img src="images/wizard-2-token.png" alt="Hopline setup wizard, step 2 of 3, 'Create a GitHub access token', with a masked token in the Access token field" width="760">

1. Click into **Access token** and paste the token you copied. Hopline hides it as dots.
2. Click **Continue**.

The screen also shows a short reminder of the GitHub steps from section 2.

### Step 3 of 3: Set up your vault key

<img src="images/wizard-3-vault-key.png" alt="Hopline setup wizard, step 3 of 3, 'Set up your vault key', showing a generated key that starts with hopline-v1-" width="760">

1. Click **Create vault key**. Hopline fills the **Hopline vault key** field with a key that starts with `hopline-v1-`.
2. **Copy the key into your password manager now.** Give the entry a name such as "Hopline vault key (hopline-vault)". Hopline reminds you: "Copy this key to your password manager. You'll need it to open the Hopline vault on another device."
3. Click **Connect and sync**.

### Check that it worked

<img src="images/wizard-4-connected.png" alt="Hopline Vault page after the first sync, showing the repository you/hopline-vault, 'Synced just now' and the message 'Synced 0 connections, 0 vault identities, and 0 snippets.'" width="760">

Hopline opens the **Vault** page. You should see:

- **GitHub repository:** `<your-username>/hopline-vault`
- **Synced just now** under the **Sync now** button
- A green message: **Synced 0 connections, 0 vault identities, and 0 snippets.** The zeros are right. The vault is new and empty.

If you see a red message instead, go to [Troubleshooting](#7-troubleshooting).

On GitHub, open the repository. It now holds Hopline's files (`hopline-vault.json` and folders for connections, identities and snippets). You can read the entry names there. Everything else is encrypted.

---

## 4. Add your connections to the vault

A new vault starts empty. Your existing connections are still in **This device (local)**. Pick one of these ways to bring them over.

**Option A: copy a connection.** On **Connections**, open a row's three-dot menu (**⋯**) and choose **Copy**. The **Copy connection to another vault** window opens. Under **Destination vault**, pick `<your-username>/hopline-vault`. Repeat for each connection. Identities and snippets have their own **Copy** buttons.

**Option B: move everything at once with a backup.**

1. Open **Workspace settings** (the sliders button in the top bar) → **Device** → **Vault backup**.
2. Under **Vault**, choose **This device (local)**. Enter an **Export passphrase** of at least 12 characters and click **Export backup**.
3. Under **Vault**, choose `<your-username>/hopline-vault`.
4. Click **Import backup**, pick the file and enter the passphrase. Hopline adds copies to the selected vault, and they sync by themselves.

**Option C: start fresh.** Select the GitHub vault, then use **New**, or **Import from SSH config** in the **⋯** menu next to **New**. Everything you save there syncs.

Hopline syncs on its own: when it starts, a few seconds after each change, when you switch back to it, and every 5 minutes. **Sync now** on the **Vault** page runs it right away.

---

## 5. Add a second device or your phone

On each new device you need three things: the **same repository**, **a token**, and the **same vault key**.

> [!IMPORTANT]
> On the new device, paste the vault key from your password manager. Do **not** click **Create vault key**. A second key cannot open the vault you already made.

### Before you start

- Install Hopline on the new device. See [Download and install](../README.md#download-and-install).
- Get your token. You have two choices:
  - **One token per device (recommended).** Repeat [step 2](#2-create-an-access-token) and name the token after the device, for example `Hopline phone`. If a device is lost, you delete only its token.
  - **Reuse the same token.** Paste the one you already have. This is quicker, but GitHub only shows a token once, so you need a copy in your password manager.
- Open your password manager on the new device, or have the vault key ready to paste.

### On the new device

<img src="images/second-device-key.png" alt="Setup wizard, step 3 of 3 on a second computer: the Hopline vault key field is empty with the hint 'Paste your Hopline vault key'" width="760">

1. Open Hopline. The **Set up Hopline** wizard starts. If it does not, go to **Vault** → **Setup wizard**.
2. **Step 1:** type the same repository, `<your-username>/hopline-vault`. Click **Continue**.
3. **Step 2:** paste the token. Click **Continue**.
4. **Step 3:** paste your vault key into **Hopline vault key**. Click **Connect and sync**.

Hopline pulls your vault and shows the message "Synced N connections, …". Your connections appear in the list.

### On your phone

The steps are the same. Android shows the wizard in a single column.

<table>
  <tr>
    <td><img src="images/phone-wizard-key.png" alt="Phone: wizard step 3 of 3 with the empty Hopline vault key field" width="260"></td>
    <td><img src="images/phone-list.png" alt="Phone: the connection list after the first sync, showing the same nine connections as the desktop" width="260"></td>
  </tr>
  <tr>
    <td align="center">Step 3: paste the vault key</td>
    <td align="center">After the first sync</td>
  </tr>
</table>

> [!TIP]
> On a phone, copying long secrets from a password manager app is easier than typing. Open the token page and your password manager on the phone, copy, then switch to Hopline and paste.

### Everything in one place

<img src="images/devices.png" alt="The same connection list on a desktop and on a phone" width="760">

---

## 6. Keep it working: renew, revoke, move

### See your vault key again

On a device that is already connected: **Vault** → **Show saved key**. Hopline fills the key into the **Hopline vault key** field. Copy it to your password manager.

### Renew an expired token

GitHub turns a token off on its expiry date, and it cannot bring it back. Make a new token with the same settings and give it to Hopline.

1. On GitHub, make a new fine-grained token. Follow [step 2](#2-create-an-access-token) again. (A GitHub page for the old token may offer a **Regenerate token** button. A new token made by hand works too.)
2. In Hopline, open **Vault**.
3. Under **GitHub repository**, choose `<your-username>/hopline-vault`.
4. Click into **Access token** (it says **Saved on this device**) and paste the new token.
5. Click **Sync now**.

Do this on each device that used the old token. If you gave every device its own token, you only renew the ones that expired.

### Revoke a token

Revoke a token when a device is lost, you no longer use it, or you think someone saw it.

1. On GitHub: **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens**. (Direct link: [github.com/settings/personal-access-tokens](https://github.com/settings/personal-access-tokens).)
2. Find the token and click **Delete** next to it.

The device that used it stops syncing right away and shows **GitHub rejected the token.** Your vault and your data stay as they are. To give that device (or a new one) access again, create a new token and paste it as described above.

Your vault key stays valid. Revoking a token does not change it.

### Remove a vault from one device

**Vault** → pick the repository → **Remove vault**. Hopline removes the vault, its saved token and its entries from this device. Anything not yet synced is lost. The repository on GitHub stays as it is.

### Move to a different repository or start over

Create a new private repository, then in Hopline use **Vault** → **Add repository** and go through the wizard with a new token and a new vault key. Copy your connections over (see [step 4](#4-add-your-connections-to-the-vault)).

---

## 7. Troubleshooting

Hopline shows errors on the **Vault** page in the red message under the buttons. While sync is stopped, the quiet status line reads **Sync paused:** followed by the same message.

| What you see in Hopline | What it means | What to do |
| --- | --- | --- |
| **GitHub rejected the token.** | GitHub says the token is wrong, expired or deleted. | Check that you pasted the whole token (it starts with `github_pat_`). If it expired or was deleted, [renew it](#renew-an-expired-token). |
| **GitHub denied access. Check the token's repository permissions or try again later.** | The token works but may not touch this repository, or Contents is not set to **Read and write**. This message can also appear when GitHub limits requests for a while. | Open the token on GitHub. Check **Repository access** lists `hopline-vault` and **Contents** is **Read and write**. If the repository belongs to an organisation, check an owner has approved the token. Then try again. |
| **GitHub could not open the repository `owner/name`. Check the spelling and that the token is approved for this repository.** (error 404) | GitHub cannot find a repository with that name for this token. Usually the name has a typo, the **Resource owner** is wrong, or the token was not given this repository. | Compare the name with the address bar on GitHub. Check the token's **Resource owner** is the account that owns the repository and its **Selected repositories** contains it. |
| **Choose a private repository to sync the vault.** | The repository is public. | Make it **Private** in the repository settings on GitHub. |
| **Enter a GitHub repository URL or owner/repository.** | The repository field is empty or the text is not an address. | Type `owner/hopline-vault` or paste the address from your browser. |
| **Paste your GitHub access token.** | Step 2 needs a token on a device that has none saved. | Paste the token. |
| **Create or enter a Hopline vault key to sync.** / **Paste the full vault key.** | The vault key field is empty or incomplete. | Paste the whole key. It starts with `hopline-v1-`. |
| **Paste the Hopline vault key from your other device to unlock this repository.** | The repository already holds a vault and you left the key empty. | Paste the key from your password manager. |
| **Hopline could not unlock the vault file. Check your Hopline vault key.** | The vault key does not match the one that encrypted the vault. | Paste the key from your password manager. Do not create a new key. If you pasted it correctly, open **Vault** → **Show saved key** on a device that already syncs, and compare. |
| **Hopline could not open the saved GitHub token. Paste your token again.** / **…saved Hopline vault key. Paste your backup key.** | This device cannot read what it saved. This happens after you reset the device's data or lose its device key. | Paste the token and the key again and sync. |
| **Could not reach GitHub. Check your connection and try again.** | You are offline or GitHub is unreachable. | Nothing is lost. Hopline keeps your changes and syncs when GitHub is reachable. The status line shows **Offline, N changes waiting**. |
| **GitHub reports a repository conflict. Sync again.** / **GitHub rejected the update. Sync again and check the branch's write permissions.** | Another device wrote at the same moment, or the token cannot write to the branch. | Click **Sync now**. If it repeats, check **Contents** is **Read and write**, and that the default branch has no rule that blocks pushes. |
| **This Hopline vault was written by a newer version of Hopline. Update Hopline on this device to sync.** | Another device runs a newer version. | Update Hopline on this device. |
| **A vault file does not match the encrypted vault index. It may have been replaced or rolled back on GitHub.** | Someone or something changed files in the repository outside Hopline. | Do not edit the repository by hand. Look at the repository's commit history on GitHub, and use **Workspace settings → Sync & history → Restore vault to this point** if needed. |

### The vault key does not match

You see **Hopline could not unlock the vault file. Check your Hopline vault key.** on a new device.

1. Open your password manager and copy the vault key again. Paste it without spaces before or after. The whole key is `hopline-v1-` followed by 43 characters.
2. Check you did not click **Create vault key** on this device. That makes a different key.
3. If you cannot find the key anywhere, open Hopline on a device that already syncs and use **Vault** → **Show saved key**.
4. If no device has the key, the vault on GitHub cannot be opened by anyone. Start a new vault with a new repository and a new key. See [Move to a different repository or start over](#move-to-a-different-repository-or-start-over). A device that still holds your connections can copy them into the new vault.

### Sync keeps failing and you cannot tell why

1. Open the repository on GitHub and check it is **Private** and has recent commits from Hopline.
2. Open the token on GitHub and check the expiry date, the selected repository and **Contents: Read and write**.
3. In Hopline, open **Vault** and click **Sync now**. Read the message.
