# Changesets

Every pull request that changes what users get (code, CLI output, docs that ship in the package) adds a changeset:

```sh
npx changeset
```

Pick the bump (giraffe is 0.x: a minor bump may break things, see SECURITY.md) and write one or two plain sentences for
the changelog. The release workflow collects changesets into a "Version packages" pull request; merging it publishes.
