interface AssociatedPullRequest {
  number: number;
  merged_at: string | null;
}

/** The merged PR GitHub associates with a commit, or null when there is none. */
async function mergedPullRequest(
  list: () => Promise<{ data: ReadonlyArray<AssociatedPullRequest> }>,
): Promise<number | null> {
  try {
    const { data } = await list();
    // Open PRs whose branch contains the commit are listed too; only a merged one shipped it.
    return data.find((pr) => pr.merged_at !== null)?.number ?? null;
  } catch (error: unknown) {
    // GitHub does not know the commit, which must not cost the other PRs their comments.
    if (error instanceof Error && 'status' in error && error.status === 422) {
      return null;
    }
    throw error;
  }
}

export { mergedPullRequest };
