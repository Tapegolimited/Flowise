# Flowise editor chat controls

This directory contains the MIT-licensed [upstream chat UI](https://github.com/FlowiseAI/FlowiseChatEmbed/tree/38f0e0bec679be74ddb026cf6b2e8152ccef5e48) with its [React wrapper](https://github.com/FlowiseAI/FlowiseEmbedReact/tree/349c39bce2c1608ed12847084864b59875c8bbc1). See LICENSE. The input commits correspond to release 3.1.6. The fork keeps both npm packages pinned as controls.

The publisher inlines a web bundle in the React entry. Installing newer libraries beside it leaves the precompiled copies in place. Generate the wrapper with external runtime imports so Vite links the application's reviewed versions. The sole Zod import in the lead form resolves to the reviewed v3 API. No other UI source, session storage or message handling is changed. The application build checks the wrapper digest, resolved modules and compiled chunks. Revert the alias, generated file, manifests, build proof and review changes together if necessary. A reversal reopens the bundled component review.

## Reproduction

Use fresh detached checkouts of the two exact GitHub commits above. Use Node 24.24.0 and Yarn Classic 1.22.22 in a disposable workspace. Set FORK to the absolute fork path, WEB and REACT to those upstream directories and OUT to a fresh private directory. Only run the build tooling after reviewing the pinned inputs. Keep the older toolchain separate from the service and exclude it from any release image.

```sh
export NODE_ENV=production HUSKY=0
(cd "$REACT" && npm pkg set devDependencies.flowise-embed=3.1.6)
for package in "$WEB" "$REACT"
do
    (cd "$package" && yarn install --production=false --ignore-scripts --non-interactive --frozen-lockfile)
done
for variant in control shared
do
    for package in "$WEB" "$REACT"
    do
        (cd "$package" && node "$FORK/security/reproduce-editor.mjs" "$variant" "$OUT") || exit 1
    done
done
cmp "$OUT/editor-build-shared/index.js" "$FORK/packages/ui/vendor/flowise-embed-react-3.1.6.mjs"
```

The first pass requires exact reproduction of web.js, web.umd.js and the React index before evaluating the shared build. The second pass has no inlined third-party package modules. Each pass records runtime, lockfile, package and artifact details. The shared React output is an ES module for this editor only. Never substitute it for the WordPress embed or editable learner client.
