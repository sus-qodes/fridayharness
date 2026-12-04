import {
  type BuildOptions,
  buildGraph,
  type CodeGraph,
  type FactsCache,
  isFridayOwn,
  type MerkleStore,
  openFactsCache,
  openMerkleStore,
  openSearchIndex,
  type SearchHit,
  type SearchIndex,
} from '@friday/code-graph';
import { GitRoot, type SourceIdentity } from '@friday/git';
import { FridayError } from '@friday/protocol';

interface RootGraph {
  root: Promise<GitRoot>;
  latest?: CodeGraph;
  building?: { promise: Promise<CodeGraph> };
}

/**
 * Code graphs of the project's checkouts (ADR-0020, ADR-0023): the main checkout and each task
 * worktree, rebuilt when that checkout's source version changes. One facts cache serves them
 * all, so a file is parsed once whichever checkout holds it.
 */
export class GraphService {
  #cache: FactsCache | undefined;
  #merkle: MerkleStore | undefined;
  #search: SearchIndex | undefined;
  readonly #roots = new Map<string, RootGraph>();

  constructor(
    private readonly opts: { root: string; cacheDir: string; maxRoots?: number; build?: typeof buildGraph },
  ) {}

  private cache(): FactsCache {
    this.#cache ??= openFactsCache(this.opts.cacheDir);
    return this.#cache;
  }

  private merkle(): MerkleStore {
    this.#merkle ??= openMerkleStore(this.opts.cacheDir);
    return this.#merkle;
  }

  private index(): SearchIndex {
    this.#search ??= openSearchIndex(this.opts.cacheDir);
    return this.#search;
  }

  private entry(root: string): RootGraph {
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    let e = this.#roots.get(key);
    if (e) {
      // Most recently used last.
      this.#roots.delete(key);
    } else {
      const entry: RootGraph = {
        root: GitRoot.open(root).catch((error: unknown) => {
          if (this.#roots.get(key) === entry) this.#roots.delete(key);
          throw error;
        }),
      };
      e = entry;
    }
    this.#roots.set(key, e);
    while (this.#roots.size > (this.opts.maxRoots ?? 16)) {
      const oldest = this.#roots.keys().next().value as string;
      this.#roots.delete(oldest);
    }
    return e;
  }

  /**
   * The graph of a checkout (the main one by default) at its current version; one build at a time.
   * An approximate identity (sizes and times) does not prove the code is unchanged, so its graph is
   * built again; the content-addressed parse cache keeps that cheap (review F13). A caller that
   * just read the checkout's identity (the context compiler) passes it, so it is not read twice.
   */
  async graph(
    root: string = this.opts.root,
    known?: SourceIdentity | null,
    build: { onProgress?: BuildOptions['onProgress'] } = {},
  ): Promise<CodeGraph> {
    const e = this.entry(root);
    const git = await e.root;
    const identity = known ?? (await git.identity());
    if (e.latest?.version === identity.version && identity.basis === 'content') return e.latest;
    // If another caller is already building, wait for it and then re-read the current identity. The
    // checkout may have changed while that build ran; returning the in-flight graph to a newer
    // caller would expose a stale graph until the next request (review M14.10 race).
    if (e.building) {
      await e.building.promise;
      return this.graph(root, undefined, build);
    }
    // Reserve the build before listing files so an open graph drawer can join the background build.
    const promise = this.buildCheckout(e, git, identity, build);
    e.building = { promise };
    try {
      e.latest = await promise;
      return e.latest;
    } finally {
      if (e.building?.promise === promise) e.building = undefined;
    }
  }

  private async buildCheckout(
    entry: RootGraph,
    git: GitRoot,
    identity: SourceIdentity,
    build: { onProgress?: BuildOptions['onProgress'] },
  ): Promise<CodeGraph> {
    // The Merkle tree keeps facts for unchanged files even when Git has approximate source identity.
    const files = (await git.files()).filter((f) => !isFridayOwn(f));
    const scan = await this.merkle().scan(git.root, files);
    const previous = entry.latest;
    if (previous?.treeHash === scan.root_hash && identity.basis !== 'content') return previous;
    const changedPaths = previous?.treeHash === scan.previous_root_hash ? scan.changed : null;
    const graph = await (this.opts.build ?? buildGraph)(git, {
      cache: this.cache(),
      identity,
      files,
      changedPaths,
      treeHash: scan.root_hash,
      ...(previous ? { previous } : {}),
      ...(build.onProgress ? { onProgress: build.onProgress } : {}),
    });
    this.index().replace(git.root, graph);
    return graph;
  }

  /** Keyword search over a checkout's symbols and files (BM25), the main checkout's by default. */
  async search(
    query: string,
    opts: { limit?: number; kind?: 'symbol' | 'file'; root?: string } = {},
  ): Promise<SearchHit[]> {
    const root = opts.root ?? this.opts.root;
    await this.graph(root);
    return this.index().search((await this.entry(root).root).root, query, opts);
  }

  /** Forgets every parsed file and builds the main checkout's graph again (`friday graph reindex`). */
  async reindex(): Promise<CodeGraph> {
    for (const e of this.#roots.values()) {
      if (e.building) await e.building.promise.catch(() => undefined);
      e.latest = undefined;
    }
    this.cache().clear();
    this.merkle().clear();
    this.index().clear();
    return this.graph();
  }

  close(): void {
    this.#cache?.close();
    this.#cache = undefined;
    this.#merkle?.close();
    this.#merkle = undefined;
    this.#search?.close();
    this.#search = undefined;
  }
}

export function summary(g: CodeGraph) {
  return {
    version: g.version,
    stats: g.stats,
    symbols: { count: g.symbols.length, edges: g.stats.symbol_edges },
    tree_hash: g.treeHash,
    contracts: g.contracts().map((n) => ({ path: n.path, area: n.area, consumers: n.contract?.areas ?? [] })),
    unsupported: g.unsupported(),
    skipped: g.skipped,
  };
}

/** What the graph knows about one file: what it imports, who imports it, its tests and neighbours. */
export function query(g: CodeGraph, rawPath: string, depth: number) {
  const file = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const node = g.nodes.get(file);
  if (!node) {
    // The words the interface recognises: "is not in the code graph" (2026-11-18).
    throw new FridayError(
      'invalid_request',
      `${file} is not in the code graph of your project folder (it holds the TypeScript and JavaScript files git sees there)`,
    );
  }
  return {
    version: g.version,
    node,
    dependencies: g.dependencies(file),
    consumers: g.consumers(file),
    tests: g.testsOf(file),
    neighbourhood: [...g.neighbourhood(file, depth)]
      .filter(([p]) => p !== file)
      .map(([path, distance]) => ({ path, distance }))
      .sort((a, b) => a.distance - b.distance || a.path.localeCompare(b.path)),
  };
}
