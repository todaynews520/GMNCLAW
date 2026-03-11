import type { DocsPublishStore, DocsTransport } from "../docs";
import { publishDocsSummaryJob } from "../docs";

export async function runDocsPublishJob(params: {
  jobId: string;
  store: DocsPublishStore;
  transport: DocsTransport;
  parentNodeToken: string;
  now?: () => Date;
}) {
  return publishDocsSummaryJob(params);
}
