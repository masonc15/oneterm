<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img src=".github/assets/logo-light.svg" alt="oneterm" width="360">
  </picture>
</p>

<p align="center"><strong>OneTab for Ghostty.</strong></p>

oneterm saves your [Ghostty](https://ghostty.org) tabs to a list and closes them, including any [pi](https://pi.dev), [Claude Code](https://code.claude.com/docs/en/overview), or [Codex](https://developers.openai.com/codex/cli) sessions running in them. Then you can bring them back one at a time when you actually need them, instead of staring at 15 tabs. It works for sessions on other machines over SSH too.

I built this for my own setup and I'm sharing it as-is. It should work on your Mac with a little setup, but I'm not planning to support it, so fork it if you want it to work differently.

<p align="center">
  <img src=".github/assets/screenshot.png" alt="The oneterm page, with stashed Claude Code, Codex, and pi sessions grouped by when they were stashed" width="760">
</p>

## How it works

When you run `oneterm stash`, it asks Ghostty for every open tab through its [AppleScript interface](https://ghostty.org/docs/features/applescript) and checks what's running in each one. An idle shell gets saved as its working directory. A pi, Claude Code, or Codex session gets saved by its exact session ID, which the agent reports itself through a pi extension or lifecycle hooks. If a tab is SSHed into a host you've set up, oneterm looks at what's running on that host, so restoring it brings back the remote agent itself. Anything else, like an editor, a dev server, or an agent without the hooks, stays open, and oneterm tells you why.

It won't kill an agent in the middle of something. The tool call that's running gets to finish and its result is saved, any new tool calls get refused, and the agent stops before it talks to the model again. That session shows up as "stopped mid-task". If an agent can't get to a safe stopping point within two minutes, oneterm leaves its tab alone.

Restoring opens a new tab in the saved directory and runs `pi --session <file>`, `claude --resume <id>`, or `codex --no-daemon resume <id>`, over SSH if the session was remote. A session that was stopped mid-task also gets a short message telling the agent to continue where it left off, so it goes back to work without you typing anything. Terminals that shared a tab come back as splits. If oneterm can't verify the transcript or find the project directory, it keeps the entry so you can try again.

When you restore a local pi session, oneterm sets `PI_PROCESSES_RESTORE` to the saved session ID for that launch. A compatible pi-processes extension can then ask to restart background jobs. It remembers approvals for repeatable commands in the same folder. SSH restores and plain `pi --session` commands don't request recovery. The hub never sends commands to restart.

If you have [fast-resume](https://github.com/masonc15/fast-resume) (`fr`) installed, the page and `oneterm ls` show the titles it gives your sessions instead of the tab names, and under each one the one-line summary `fr --generate-titles` writes of where the session stands. oneterm looks them up with `fr --json --id`. Without `fr`, or for a session it hasn't summarized yet, you get the tab name and the agent's last reply. For pi tabs recovered after Ghostty closes, the page shows the last saved reply when available, since the summary can be a few turns behind.

If Ghostty goes away with tabs still open, because it crashed, you quit it, or the Mac restarted, oneterm saves those tabs for you. The LaunchAgent looks at your tabs every 15 seconds, and once the Ghostty that had them is gone, it puts what it last saw into a new group and sends a notification, so you don't have to remember which sessions were open. Ghostty's `window-save-state` already reopens plain shells in their folders, so oneterm leaves those out. Anything it can't resume, like an editor or a dev server, is saved as its command line, which gets typed in but not run when you restore it. Closing a tab or a window yourself doesn't save anything.

At login, the agent sends the saved list before inspecting live tabs or looking up titles. The page shows when the hub last received the list and warns you if recent sessions may be missing. It updates automatically when the Mac syncs.

If the Mac restarts during a stash, the LaunchAgent checks for unfinished requests. It keeps recoverable sessions without closing any new tabs. A session without a matching stop acknowledgement reopens without a continuation prompt.

## Usage

```sh
oneterm stash              # every tab
oneterm stash --others     # every tab but the front one
oneterm stash --this       # only the front tab
oneterm stash --dry-run    # list what would close and what would stay open
oneterm restore            # fzf picker. Tab selects several, Ctrl-D deletes
oneterm ls
oneterm name g123 Kobo     # name a group (no name clears it)
oneterm open               # the web page
```

In pi, `/oneterm all`, `/oneterm others`, and `/oneterm this` do the same thing.

There's also a [OneTab](https://www.one-tab.com)-style web page. A small hub on an always-on server serves it, so you can get to it from your phone or while your Mac is asleep. Click "Restore" next to a terminal or click its title to reopen just that one. "Restore all" reopens the whole group. You can also drag terminals between groups or delete them. Click a group's heading to give it a name, then press Enter. Under the header, a shelf mirrors Ghostty's tab bar, with a line where your tab limit is. Point at a tab to see fr's summary of it. Click tabs to pick which to stash, or use "Stash all". A green dot means an agent in that tab is mid-step, and stashing it waits for the step to finish. If the Mac is offline, the hub holds onto your clicks and sends them once it's back. The hub only ever sends the Mac item IDs and group names, so nothing typed into the page can make your Mac run a command.

Search checks group names, notes, titles, folders, hosts, summaries and message excerpts, including older groups. Combine it with the type menu to narrow the list. While filtering, “Restore matches” and “Delete matches” only affect the visible matches in that group. The shelf still shows all open tabs. Search terms stay in the browser.

Once you have more than 6 tabs open, you'll get a notification with a "Stash all tabs" button. You can change the limit with `tabCap` in `~/.oneterm/config.json`, or set it to 0 to turn the notification off. `nudgeRepeatMinutes` controls how often it reminds you.

## Setup

You'll need macOS, Ghostty 1.3 or later, Node 22.18 or later, Python 3.9 or later, [fzf](https://github.com/junegunn/fzf#installation), and [terminal-notifier](https://github.com/julienXX/terminal-notifier). Clone the repo to `~/workspace/oneterm`, because the pi extension, the LaunchAgent, and the [Raycast scripts](https://github.com/raycast/script-commands) all expect it there.

```sh
ln -s ~/workspace/oneterm/bin/oneterm ~/.local/bin/oneterm
pi install ~/workspace/oneterm                 # pi extension
python3 support/agents.py --install            # Claude Code and Codex hooks
sed -e "s|__ONETERM__|$PWD|g" -e "s|__HOME__|$HOME|g" launchd/com.colin.oneterm-agent.plist \
  > ~/Library/LaunchAgents/com.colin.oneterm-agent.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.colin.oneterm-agent.plist
cp raycast/*.sh ~/raycast/script-commands/     # optional Raycast commands
```

The hook installer adds the [Claude Code hooks](https://code.claude.com/docs/en/hooks) and [Codex hooks](https://developers.openai.com/codex/hooks) to your existing `~/.claude/settings.json` and `~/.codex/hooks.json`, and it backs both files up to `~/.oneterm/backups/` first. Codex will ask you to trust the new hooks once in `/hooks`. Codex also has to run with `--no-daemon`, because its shared background server makes it impossible to tell which terminal a session belongs to. The easiest fix is a shell wrapper that adds the flag to interactive `codex` calls.

For remote sessions, copy `support/agents.py` to `~/.oneterm/agents.py` on the server and run it there with `--install`. Then add the host to `remoteHosts` in `~/.oneterm/config.json` on your Mac. For pi on the server, also copy `extension/oneterm.ts` to `~/.pi/agent/extensions/` there. The server can run Linux or macOS. Right now oneterm only matches plain `ssh [-t] [-p PORT] [-l USER] [-i KEY] HOST` connections, and each login needs its own connection, so turn off `ControlMaster` for that host. If you want to keep it for scripts, `Match originalhost HOST exec "test -t 2"` with `ControlPath none` turns it off only for logins at a terminal.

To keep some scrollback for interactive SSH shells, add this to your Mac's `~/.zshrc` after setting up `remoteHosts`. Replace `nuada` with your SSH alias. If you already have an `ssh()` function, keep it and replace just its `command ssh "$@"` call with `oneterm_ssh nuada "$@"` after sourcing the helper.

```zsh
source ~/workspace/oneterm/support/ssh.zsh
ssh() { oneterm_ssh nuada "$@"; }
```

In a new Ghostty tab, `ssh nuada` now keeps the last 200 lines of output (up to 64 KiB). When you restore a shell from a stash or after Ghostty quits, oneterm prints that text above the new SSH prompt. It doesn't run the old commands or keep the old shell alive. This is plain text, not an exact screen image. Full-screen programs that use the alternate screen are skipped. Other hosts, piped commands and one-off commands like `ssh nuada uptime` bypass the recorder.

Printed secrets can be in that text. It's kept in owner-only files under `~/.oneterm/scrollback/`, not in the hub, history or restore command. Deleting a stashed shell removes its file. The Mac agent cleans up unreferenced files once they're at least an hour old. Older tabs without a recording reconnect as before.

### Stash backups

The Mac keeps up to 30 versions of `stash.json` in `~/.oneterm/backups/stash/`. It saves a private copy at agent startup, on the first save and before replacing a changed stash. It skips consecutive duplicates. If it can't back up the previous version, it won't overwrite it. These files include saved commands and message excerpts, not transcripts or SSH scrollback.

To inspect a backup without touching the live stash, copy it to a temporary folder. Pick a file from `ls -t ~/.oneterm/backups/stash/` and substitute its name below.

```sh
scratch=$(mktemp -d)
cp ~/.oneterm/backups/stash/stash-TIMESTAMP.json "$scratch/stash.json"
ONETERM_HOME="$scratch" oneterm ls
```

To reopen a missing local agent session, run `ONETERM_HOME="$scratch" oneterm restore ID` with its item ID. This leaves your current stash alone. It still needs the original transcript and folder. Remove the temporary copy when you're finished.

### The phrixus shortcut

`phrixus` and `phrixus NAME` in Ghostty use autossh and zmx. Unlike plain SSH, stashing detaches the live session. Jobs keep running, and restore reattaches with the existing scrollback and keychain access. No agent is stopped or sent a prompt. If the server is unreachable, already attached, or the name now belongs to another session, the entry stays in the stash.

While you have saved shortcuts, the Mac checks them together about every 30 seconds. “Running · detached” means the original server has no client. “Attached” means someone is connected. “Session gone” means the original server no longer exists, even if the name is back in use. “Not verified” means there's no recent answer. Restore always checks again.

Closing a tab normally still ends its session. A stash or detected Ghostty crash sets `keep=1` so the remote cleanup job leaves it alone. Deleting the stash entry doesn't kill the remote work. Use `phrixus ls` to see sessions and `phrixus kill NAME` to end one.

This integration is specific to the existing `phrixus` shell function and `/usr/local/sbin/phx-shell` on that Mac. Install `support/phrixus.py` as `~/.oneterm/phrixus.py` there, add `phrixus` to `remoteHosts` here, and have the shortcut source `support/phrixus.zsh` and call `oneterm_phrixus "$name"` instead of starting its usual tab watcher in Ghostty. Use a fresh shell after setup. Older shortcut tabs are left open.

### Hub

The hub is optional. Without `~/.oneterm/hub.json`, the LaunchAgent still saves tabs when Ghostty closes and still nudges, and you use the CLI instead of the page. The hub runs in Docker, and `./deploy-hub.sh HOST` copies it to your server over ssh and starts it. Make a random token and put it in `~/.oneterm/hub.json` on your Mac as `{"url": "...", "token": "..."}`. On the server, `~/docker/oneterm/.env` needs that same token as `ONETERM_TOKEN`, plus `ONETERM_HOSTS`, which lists every `host:port` you'll open the page with, separated by commas.

Saved command lines stay on your Mac. The page shows a generic label for those entries, but it still shows agent titles, summaries, and message excerpts.

The page itself has no login. Anyone who can reach the hub can see your stash and stash or reopen your tabs, so only run it somewhere private, like your LAN or a [Tailscale](https://tailscale.com) network. Don't put it on the public internet.

Agents you started before setting this up won't have the hooks yet, so restart them, or run `/reload-all` in pi.

## Development

`src/` has the CLI, the Mac agent, and the hub. `support/agents.py` is the hook handler, and it's also the helper that runs on SSH hosts. `extension/` is the pi extension, and `web/` is the page. State lives in `~/.oneterm`, or `$ONETERM_HOME` if you set it. `stash.json` is the list, `open.json` is the agent's record of what's running in Ghostty right now, and `history.jsonl` logs every stash, restore, and delete.

Run `npm test` for the tests. With Playwright and Chromium available, `uv run --with playwright python test/page.py` checks the page against an isolated fixture. For live testing, point `ONETERM_HOME` at a scratch directory and pass `--tabs` with the IDs of throwaway tabs, so you don't stash your real ones.
