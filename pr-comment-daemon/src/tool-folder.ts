/**
 * The pr-comment-daemon checkout, where `.env.local`, `package.json` and the gitignored token files live.
 *
 * Run from source, that is the folder above `src/`. Run as the Jive daemon, this code is inside a
 * Bun-compiled binary whose own module path is virtual (`/$bunfs/...`), so it starts from the binary's real
 * path instead: `bun run install:local` installs `dist/base` globally as a symlink into this checkout, so
 * walking up from the binary reaches it. The checkout is the first folder up whose package.json is the
 * source manifest, the one with a `jive` block; the built `dist/base/package.json` has none.
 */
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"

const SourceManifest = Schema.Struct({ name: Schema.String, jive: Schema.optional(Schema.Unknown) })

export class ToolFolder extends Context.Service<ToolFolder, {
  readonly root: string
  /** Absolute path of a file at the checkout's root, e.g. `file(".github-token")`. */
  readonly file: (name: string) => string
}>()("ToolFolder") {
  static layer = Layer.effect(
    ToolFolder,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const compiled = import.meta.dir.startsWith("/$bunfs")
      let dir = compiled ? path.dirname(yield* fs.realPath(process.execPath)) : path.dirname(import.meta.dir)

      while (true) {
        const manifest = path.join(dir, "package.json")
        // Other package.json files on the way up (dist/base/bin's has only `type`) are skipped, not errors.
        const maybeManifest = (yield* fs.exists(manifest))
          ? yield* Effect.option(Schema.decodeUnknownEffect(Schema.fromJsonString(SourceManifest))(yield* fs.readFileString(manifest)))
          : Option.none()
        if (Option.isSome(maybeManifest) && maybeManifest.value.name === "pr-comment-daemon" && maybeManifest.value.jive !== undefined) {
          const root = dir
          yield* Effect.log(`Tool folder: ${root}`)
          return { root, file: (name: string) => path.join(root, name) }
        }
        const parent = path.dirname(dir)
        if (parent === dir) {
          return yield* Effect.fail(`No pr-comment-daemon checkout above ${compiled ? process.execPath : import.meta.dir}`)
        }
        dir = parent
      }
    })
  )
}
