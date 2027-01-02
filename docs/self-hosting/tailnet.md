# One Brain on your tailnet

A One Brain server that only your company's own Tailscale network reaches. It has https and a name, and needs no DNS record and no open port.

## What you need

- A Linux machine with Docker and [Tailscale](https://tailscale.com/download), signed in to your tailnet. It needs 6 GB of memory, or 4 GB with a hosted model for search by meaning (`--embeddings`).
- MagicDNS and HTTPS Certificates switched on for the tailnet. An admin of it does that once, on the [DNS page](https://login.tailscale.com/admin/dns).
- Your user may change what Tailscale serves: `sudo tailscale set --operator=$USER`, once.

## Make the server

`tailscale status --json | jq -r .Self.DNSName` prints the machine's full name, with a dot at its end. Without that dot it is the server's domain:

    npx @useonebrain/cli server up --email <you> --team <name> --domain <the machine's full name>

The command looks at Tailscale first and stops when something is missing. It tells Tailscale where the server is last of all, once the server answers at its own port of this machine. The first certificate can take some minutes. When the last step says that the address does not answer, run the same command again.

When a step fails, the command says where that leaves the address: it leads to the server as before, or it is off the tailnet until the same command has run through. It never leads to anything but the server.

## What to know

- Every machine and every person that uses this One Brain needs Tailscale. People sign in as on any other server: with their connect link and the admin page's link. Being on the tailnet alone opens nothing.
- The root of Tailscale's https port 443 on this machine is the server's. When something else has it, the command says what, and changes nothing.
- The server knows its own entry by a note in its folder, `tailnet.json`: what it told Tailscale, and where that led. No command takes off an entry that it has no such note of. When one leads to a port of the server all the same, the command leaves it, names it and says how you take it off.
- A machine that gets another name in Tailscale: Tailscale's own command changes only what is under the name of today. So a command here takes the server's entry off under the name that its note holds, and never one under the new name that it has no note of. Tailscale then serves the old entry no more, and still keeps it written down: the command says so, and that `tailscale serve reset` takes it out, with everything else this machine serves. When another program has port 443 under the new name, the old entry cannot go without that one: the command changes nothing and says what is left.
- `--port <number>` moves the port on this machine that Tailscale hands requests to. The address stays the same.
- `--domain brain.example.com` moves the server to a public domain and takes it off the tailnet. Whatever else Tailscale serves on port 443 of this machine has to go first. Every machine then connects again with a new link.
- `onebrain server down` takes the address off the tailnet and stops the server, also after a change of the port or the domain that did not come to its end. `server up` puts it back. When Tailscale refuses, or does not say what it serves, the server stops all the same. The command says what is still there and how you take it off, and ends with an error: a script that goes on after it must not take the address for gone.
- A server that Docker stopped, and not `server down`, keeps its address on the tailnet, and nothing of One Brain answers at the port it leads to: any program of this machine can take that port. Every `onebrain server` command that ends while that is so says it last, with the address, and that `server down` takes it off and `server up` brings the server back. `server status` does not end well then. A command that was not understood says only that. The command looks in the folder of the server that this machine runs, also when it was given another one with `--dir`: Docker tells it which server a restore put here, and `server restore` and `server restore --back` look at the one that is here when they end. Two cases stay without that line. One is a server that no restore made, when the command is for another folder than its own. The other is a command without `--dir` that ends before Docker has told it which server is here (another command is at work, Docker gives no answer, or a restore stops at its key or its backups), when that server's files are not in `~/.onebrain-server`. `onebrain server status --dir <the server's folder>` says it then.
- Another machine after a restore: the name belongs to one machine. Remove the old one in Tailscale's admin console, give the new one its name, then run `server up` there.
- A restore that puts another server in the place of this one takes the address off the tailnet before this one stops, and says so. When Tailscale refuses, nothing is restored and this server runs on. When the restored server has a name on the tailnet, `server up` tells Tailscale.
- The server counts sign-in tries by the caller's address on the tailnet, which Tailscale names. A program on the server's own machine that reaches the server's port there directly can name any address of a tailnet, as it can on a server without a domain. Run nothing on that machine that you do not trust.
