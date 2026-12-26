// A stand-in for `ssh -G <host>` in the git tools' tests: "gh-work" is an alias of github.com, as a
// user's ssh config might make it; any other name is its own host.
const host = process.argv.slice(2).filter((arg) => arg !== "-G" && arg !== "--")[0] ?? "";
process.stdout.write(`user git\nhostname ${host === "gh-work" ? "github.com" : host}\nport 22\n`);
