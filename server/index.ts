import { RedisClient } from "bun";
import {
  type IRedisClient,
  Queue,
  createBunRedisClient,
  type JobType,
  type QueueMeta,
} from "bullmq";

export type QueueRef = {
  backend: "bullmq";
  name: string;
  prefix: string;
};

export type RabbitQueueInfo = {
  backend: "rabbitmq";
  name: string;
  vhost: string;
  state: string;
  durable: boolean;
  consumers: number;
  counts: {
    total: number;
    ready: number;
    unacknowledged: number;
  };
};

export const queueJobStatuses = [
  "completed",
  "failed",
  "delayed",
  "active",
  "wait",
  "waiting-children",
  "prioritized",
  "repeat",
] as const satisfies readonly JobType[];

export type QueueJobStatus = (typeof queueJobStatuses)[number];

export type RetryableJobState = "failed" | "completed";

export type CleanableJobStatus =
  | "completed"
  | "failed"
  | "delayed"
  | "wait"
  | "prioritized";

export type JobCounts = QueueRef & {
  meta: QueueMeta;
  counts: Record<QueueJobStatus, number>;
};

export type QueueInfo = JobCounts | RabbitQueueInfo;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonObject = { [key: string]: JsonValue };

export type QueueJobSummary = {
  id: string;
  name: string;
  status: QueueJobStatus;
  timestamp: number;
  data: unknown;
};

export type QueueJobsPage = {
  jobs: QueueJobSummary[];
  page: number;
  pageSize: number;
  status: QueueJobStatus | null;
  searchQuery: string;
  total: number;
  hasNextPage: boolean;
};

export type QueueJobDetails = {
  id: string;
  name: string;
  state: string;
  data: unknown;
  options: unknown;
  progress: unknown;
  returnValue: unknown;
  failedReason: string | null;
  stackTrace: string[];
  attemptsMade: number;
  attemptsStarted: number;
  stalledCounter: number;
  delay: number;
  priority: number;
  timestamp: number;
  processedOn: number | null;
  finishedOn: number | null;
  processedBy: string | null;
  logs: string[];
  logsCount: number;
};

class RedisConnection {
  isConnected: boolean = false;
  connection: IRedisClient | null = null;
  private queues = new Map<string, Queue>();

  private getQueueKey(queueRef: QueueRef) {
    return JSON.stringify([queueRef.prefix, queueRef.name]);
  }

  private getQueue(queueRef: QueueRef) {
    if (!this.connection) {
      throw new Error("Connect to Redis before accessing a queue.");
    }

    const key = this.getQueueKey(queueRef);
    const cachedQueue = this.queues.get(key);

    if (cachedQueue) return cachedQueue;

    // Passing the existing adapter makes BullMQ treat the connection as shared.
    // Closing a cached Queue therefore does not disconnect the base client.
    const queue = new Queue(queueRef.name, {
      connection: this.connection,
      prefix: queueRef.prefix,
      skipMetasUpdate: true,
    });

    this.queues.set(key, queue);

    return queue;
  }

  private async closeQueue(queueRef: QueueRef) {
    const key = this.getQueueKey(queueRef);
    const queue = this.queues.get(key);

    if (!queue) return;

    this.queues.delete(key);
    await queue.close();
  }

  private async closeMissingQueues(queueRefs: QueueRef[]) {
    const currentKeys = new Set(
      queueRefs.map((queueRef) => this.getQueueKey(queueRef)),
    );

    const staleQueues = [...this.queues.entries()].filter(
      ([key]) => !currentKeys.has(key),
    );

    const queuesToClose = staleQueues.map(([key, queue]) => {
      this.queues.delete(key);

      return queue;
    });

    await Promise.all(queuesToClose.map((queue) => queue.close()));
  }

  async connect(url: string) {
    if (this.connection) await this.disconnect();

    const rawClient = new RedisClient(url);

    const connection = createBunRedisClient(rawClient, {
      lazyConnect: true,
    });

    await connection.connect();
    this.connection = connection;
    this.isConnected = true;
    console.log("Redis connection status:", connection.status);
  }

  async disconnect() {
    const connection = this.connection;
    const queues = [...this.queues.values()];
    this.queues.clear();

    try {
      await Promise.all(queues.map((queue) => queue.close()));
    } finally {
      connection?.disconnect();
      this.connection = null;
      this.isConnected = false;
    }

    console.log("Disconnected");
  }

  async getQueues() {
    if (!this.connection) {
      throw new Error("Connect to Redis before scanning for queues.");
    }

    const queues = new Map<string, QueueRef>();
    let cursor = "0";

    do {
      const [nextCursor, keys] = await this.connection.scan(cursor, {
        MATCH: "*:*:meta",
        COUNT: 100,
      });

      cursor = nextCursor;

      for (const key of keys) {
        const match = key.match(/^(.+):([^:]+):meta$/);

        if (match?.[1] && match[2]) {
          const prefix = match[1];
          const name = match[2];
          queues.set(`${prefix}:${name}`, {
            backend: "bullmq",
            prefix,
            name,
          });
        }
      }
    } while (cursor !== "0");

    const queueRefs = [...queues.values()].sort(
      (left, right) =>
        left.prefix.localeCompare(right.prefix) ||
        left.name.localeCompare(right.name),
    );

    await this.closeMissingQueues(queueRefs);

    const jobCounts = await Promise.all(
      queueRefs.map((queue) => this.getQueueInfo(queue)),
    );

    return jobCounts;
  }

  async getQueueMeta(queueRef: QueueRef) {
    return this.getQueue(queueRef).getMeta();
  }

  async getQueueJobCounts(queueRef: QueueRef) {
    const counts = await this.getQueue(queueRef).getJobCounts(
      ...queueJobStatuses,
    );

    return {
      completed: counts.completed ?? 0,
      failed: counts.failed ?? 0,
      delayed: counts.delayed ?? 0,
      active: counts.active ?? 0,
      wait: counts.wait ?? 0,
      "waiting-children": counts["waiting-children"] ?? 0,
      prioritized: counts.prioritized ?? 0,
      repeat: counts.repeat ?? 0,
    } satisfies Record<QueueJobStatus, number>;
  }

  async getQueueInfo(queueRef: QueueRef): Promise<JobCounts> {
    const [meta, counts] = await Promise.all([
      this.getQueueMeta(queueRef),
      this.getQueueJobCounts(queueRef),
    ]);

    return { ...queueRef, meta, counts };
  }

  private validateJobsPage(page: number, pageSize: number) {
    if (!Number.isInteger(page) || page < 1) {
      throw new Error("Job page must be a positive integer.");
    }

    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new Error("Job page size must be a positive integer.");
    }
  }

  private async collectMatchingJobs(
    queue: Queue,
    status: QueueJobStatus,
    statusCount: number,
    normalizedQuery: string,
    pageStart: number,
    pageEnd: number,
    jobs: QueueJobSummary[],
    matchCount: number,
  ) {
    const batchSize = 250;

    for (let start = 0; start < statusCount; start += batchSize) {
      const batch = await queue.getJobs(
        [status],
        start,
        Math.min(start + batchSize, statusCount) - 1,
        true,
      );

      for (const job of batch) {
        const id = job.id ?? "(no id)";

        const matches =
          id.toLowerCase().includes(normalizedQuery) ||
          job.name.toLowerCase().includes(normalizedQuery);

        if (!matches) continue;

        if (matchCount >= pageStart && matchCount < pageEnd) {
          jobs.push({
            id,
            name: job.name,
            status,
            timestamp: job.timestamp,
            data: job.data,
          });
        }

        matchCount += 1;
      }
    }

    return matchCount;
  }

  private async getSearchedQueueJobs(
    queue: Queue,
    statuses: QueueJobStatus[],
    counts: Record<string, number>,
    normalizedQuery: string,
    pageStart: number,
    pageEnd: number,
  ) {
    const jobs: QueueJobSummary[] = [];
    let total = 0;

    for (const status of statuses) {
      total = await this.collectMatchingJobs(
        queue,
        status,
        counts[status] ?? 0,
        normalizedQuery,
        pageStart,
        pageEnd,
        jobs,
        total,
      );
    }

    return { jobs, total };
  }

  private async getUnfilteredQueueJobs(
    queue: Queue,
    statuses: QueueJobStatus[],
    counts: Record<string, number>,
    pageStart: number,
    pageEnd: number,
  ) {
    let statusStart = 0;

    const jobsByStatus = await Promise.all(
      statuses.map(async (status) => {
        const statusCount = counts[status] ?? 0;
        const start = Math.max(0, pageStart - statusStart);
        const end = Math.min(statusCount, pageEnd - statusStart) - 1;
        statusStart += statusCount;

        if (start > end) return [];

        const jobs = await queue.getJobs([status], start, end, true);

        return jobs.map(
          (job): QueueJobSummary => ({
            id: job.id ?? "(no id)",
            name: job.name,
            status,
            timestamp: job.timestamp,
            data: job.data,
          }),
        );
      }),
    );

    return jobsByStatus.flat();
  }

  async getQueueJobs(
    queueRef: QueueRef,
    page: number,
    pageSize: number,
    status: QueueJobStatus | null = null,
    searchQuery = "",
  ) {
    if (!this.connection) {
      throw new Error("Connect to Redis before fetching jobs.");
    }

    this.validateJobsPage(page, pageSize);

    const queue = this.getQueue(queueRef);

    const statuses: QueueJobStatus[] = status
      ? [status]
      : [...queueJobStatuses];

    const counts = await queue.getJobCounts(...statuses);

    const unfilteredTotal = statuses.reduce(
      (sum, currentStatus) => sum + (counts[currentStatus] ?? 0),
      0,
    );

    const pageStart = (page - 1) * pageSize;
    const pageEnd = pageStart + pageSize;
    const query = searchQuery.trim();
    const normalizedQuery = query.toLowerCase();

    if (normalizedQuery) {
      const { jobs, total } = await this.getSearchedQueueJobs(
        queue,
        statuses,
        counts,
        normalizedQuery,
        pageStart,
        pageEnd,
      );

      return {
        jobs,
        page,
        pageSize,
        status,
        searchQuery: query,
        total,
        hasNextPage: pageEnd < total,
      } satisfies QueueJobsPage;
    }

    const jobs = await this.getUnfilteredQueueJobs(
      queue,
      statuses,
      counts,
      pageStart,
      pageEnd,
    );

    return {
      jobs,
      page,
      pageSize,
      status,
      searchQuery: query,
      total: unfilteredTotal,
      hasNextPage: pageEnd < unfilteredTotal,
    } satisfies QueueJobsPage;
  }

  async removeQueueJob(queueRef: QueueRef, jobId: string) {
    const removed = await this.getQueue(queueRef).remove(jobId);

    if (removed === 0) {
      throw new Error(`Job "${jobId}" was not found or is currently locked.`);
    }
  }

  async retryQueueJob(queueRef: QueueRef, jobId: string) {
    const job = await this.getQueue(queueRef).getJob(jobId);

    if (!job) {
      throw new Error(`Job "${jobId}" was not found.`);
    }

    const state = await job.getState();

    if (state !== "failed" && state !== "completed") {
      throw new Error(`Job "${jobId}" cannot be retried while it is ${state}.`);
    }

    await job.retry(state);
  }

  async getQueueJobDetails(queueRef: QueueRef, jobId: string) {
    const queue = this.getQueue(queueRef);
    const job = await queue.getJob(jobId);

    if (!job) {
      throw new Error(`Job "${jobId}" was not found.`);
    }

    const [state, jobLogs] = await Promise.all([
      job.getState(),
      queue.getJobLogs(jobId, 0, -1, true),
    ]);

    return {
      id: job.id ?? jobId,
      name: job.name,
      state,
      data: job.data,
      options: job.opts,
      progress: job.progress,
      returnValue: job.returnvalue,
      failedReason: job.failedReason || null,
      stackTrace: job.stacktrace ?? [],
      attemptsMade: job.attemptsMade,
      attemptsStarted: job.attemptsStarted,
      stalledCounter: job.stalledCounter,
      delay: job.delay,
      priority: job.priority,
      timestamp: job.timestamp,
      processedOn: job.processedOn ?? null,
      finishedOn: job.finishedOn ?? null,
      processedBy: job.processedBy ?? null,
      logs: jobLogs.logs,
      logsCount: jobLogs.count,
    } satisfies QueueJobDetails;
  }

  async addQueueJob<Data>(queueRef: QueueRef, name: string, data: Data) {
    const job = await this.getQueue(queueRef).add(name, data);

    return {
      id: job.id ?? "(no id)",
      name: job.name,
      status: "wait",
      timestamp: job.timestamp,
      data: job.data,
    } satisfies QueueJobSummary;
  }

  async obliterateQueue(queueRef: QueueRef) {
    await this.getQueue(queueRef).obliterate();
    await this.closeQueue(queueRef);
  }

  async drainQueue(queueRef: QueueRef) {
    await this.getQueue(queueRef).drain(true);
  }

  async cleanQueueJobs(
    queueRef: QueueRef,
    graceMs: number,
    limit: number,
    status: CleanableJobStatus,
  ) {
    if (!Number.isInteger(graceMs) || graceMs < 0) {
      throw new Error("Clean grace period must be a non-negative integer.");
    }

    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error("Clean limit must be a positive integer.");
    }

    return this.getQueue(queueRef).clean(graceMs, limit, status);
  }

  async retryJobs(queueRef: QueueRef, state: RetryableJobState) {
    await this.getQueue(queueRef).retryJobs({ state });
  }

  async setQueuePaused(queueRef: QueueRef, paused: boolean) {
    const queue = this.getQueue(queueRef);

    if (paused) {
      await queue.pause();
    } else {
      await queue.resume();
    }
  }

  async setQueueConcurrency(queueRef: QueueRef, concurrency: number) {
    if (!Number.isInteger(concurrency) || concurrency <= 0) {
      throw new Error("Concurrency must be a positive integer.");
    }

    await this.getQueue(queueRef).setGlobalConcurrency(concurrency);
  }

  async rateLimitQueue(queueRef: QueueRef, durationMs: number) {
    if (!this.connection) {
      throw new Error("Connect to Redis before rate limiting a queue.");
    }

    if (!Number.isInteger(durationMs) || durationMs <= 0) {
      throw new Error("Rate limit duration must be a positive integer.");
    }

    await this.getQueue(queueRef).rateLimit(durationMs);
  }
}

export const redisConnection = new RedisConnection();

function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: JsonValue | undefined): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function rabbitQueueInfo(value: JsonValue): RabbitQueueInfo {
  if (!isJsonObject(value)) {
    throw new Error("RabbitMQ returned an invalid queue.");
  }

  const name = value.name;
  const vhost = value.vhost;

  if (!isString(name) || !isString(vhost)) {
    throw new Error("RabbitMQ returned an invalid queue.");
  }

  const count = (field: string) => {
    const countValue = value[field];

    return isFiniteNumber(countValue) ? countValue : 0;
  };

  return {
    backend: "rabbitmq",
    name,
    vhost,
    state: isString(value.state) ? value.state : "unknown",
    durable: value.durable === true,
    consumers: count("consumers"),
    counts: {
      total: count("messages"),
      ready: count("messages_ready"),
      unacknowledged: count("messages_unacknowledged"),
    },
  };
}

export class RabbitConnection {
  isConnected = false;
  private baseUrl: URL | null = null;
  private authorization: string | null = null;

  constructor(private fetcher: typeof fetch = fetch) {}

  private async request(path: string): Promise<JsonValue> {
    if (!this.baseUrl) throw new Error("Connect to RabbitMQ first.");

    const basePath = this.baseUrl.pathname.replace(/\/$/, "");
    const url = new URL(`${basePath}/api/${path}`, this.baseUrl);

    const response = await this.fetcher(url, {
      headers: this.authorization
        ? { Authorization: this.authorization }
        : undefined,
    });

    if (!response.ok) {
      throw new Error(
        `RabbitMQ API returned ${response.status} ${response.statusText}.`,
      );
    }

    return response.json();
  }

  async connect(value: string) {
    const url = new URL(value);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(
        "RabbitMQ Management URLs must start with http:// or https://",
      );
    }

    this.authorization =
      url.username || url.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}`
        : null;
    url.username = "";
    url.password = "";
    this.baseUrl = url;

    try {
      await this.request("overview");
      this.isConnected = true;
    } catch (error) {
      this.baseUrl = null;
      this.authorization = null;
      throw error;
    }
  }

  async disconnect() {
    this.baseUrl = null;
    this.authorization = null;
    this.isConnected = false;
  }

  async getQueues(): Promise<RabbitQueueInfo[]> {
    const queues: JsonValue[] = [];
    let page = 1;
    let pageCount = 1;

    do {
      const result = await this.request(
        `queues?page=${page}&page_size=500&pagination=true&disable_stats=true&enable_queue_totals=true`,
      );

      if (Array.isArray(result)) {
        queues.push(...result);
        break;
      }

      if (!isJsonObject(result) || !Array.isArray(result.items)) {
        throw new Error("RabbitMQ returned an invalid queue list.");
      }

      queues.push(...result.items);
      const queuePageCount = result.page_count;
      pageCount =
        isFiniteNumber(queuePageCount) &&
        Number.isInteger(queuePageCount) &&
        queuePageCount >= page
          ? queuePageCount
          : page;
      page += 1;
    } while (page <= pageCount);

    return queues
      .map(rabbitQueueInfo)
      .sort(
        (left, right) =>
          left.vhost.localeCompare(right.vhost) ||
          left.name.localeCompare(right.name),
      );
  }
}

const rabbitConnection = new RabbitConnection();

class QueueConnection {
  private active: RedisConnection | RabbitConnection | null = null;

  get isConnected() {
    return this.active?.isConnected ?? false;
  }

  async connect(url: string) {
    const next =
      url.startsWith("redis://") || url.startsWith("rediss://")
        ? redisConnection
        : url.startsWith("http://") || url.startsWith("https://")
          ? rabbitConnection
          : null;

    if (!next) {
      throw new Error(
        "Use a redis:// URL for BullMQ or an http(s):// Management URL for RabbitMQ.",
      );
    }

    await this.active?.disconnect();
    await next.connect(url);
    this.active = next;
  }

  async disconnect() {
    await this.active?.disconnect();
    this.active = null;
  }

  async getQueues(): Promise<QueueInfo[]> {
    if (!this.active) throw new Error("Connect to a queue backend first.");

    return this.active.getQueues();
  }
}

export const queueConnection = new QueueConnection();
