# Releasing

`version` in `package.json` decides what is released.

1. Run `npm version <version> --no-git-tag-version`, add the version to `CHANGELOG.md`, open a pull request and merge it into `main`.
2. Once CI passes on `main`, `tag-release.yml` sees that the version changed, tags the commit `v<version>` and starts `release.yml`.
3. `release.yml` tests and packages the extension, and leaves a **draft** GitHub release with the `.vsix`.
4. Download the `.vsix` from the draft, install it and try it.
5. Publish the draft. `publish-extension.yml` puts that same file on the VS Code Marketplace. A pre-release stays on GitHub until "Set as a pre-release" is unticked.

If publishing to the Marketplace fails, run **Publish VS Code extension** by hand on the release's tag.

## One-time setup

- **The repository.** `package.json` expects `github.com/zaccomode/not-shit-markdown`.
- **The `release` environment.** In the repository's Settings → Environments, add `release` and limit it to tags matching `v*`.
- **Trusted Publishing.** On the `zaccomode` publisher at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage), add a policy for this repository, the workflow `publish-extension.yml` and the environment `release`. The workflow signs in with it, so there is no token to store. Renaming the workflow means updating the policy.
