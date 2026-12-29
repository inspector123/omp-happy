import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { z } from 'zod';
import { logger } from '@/ui/logger';
import { augmentedPathEnv, resolveOmpBinary } from '@/omp/ompUsage';

const REQUEST_TIMEOUT_MS = 20_000;
/** Includes the model's hidden reasoning. A low limit cuts the tool input off mid-JSON. */
const MAX_TOKENS = 3000;
/** Stop the child after this long without a request so an idle daemon holds no extra process. */
const IDLE_SHUTDOWN_MS = 10 * 60_000;

const responseSchema = z.object({
    id: z.number(),
    status: z.number(),
    body: z.unknown(),
});

const toolMessageSchema = z.object({
    content: z.array(z.looseObject({ type: z.string(), input: z.unknown().optional() })),
});

export interface ToolCallRequest {
    model: string;
    system: string;
    user: string;
    toolName: string;
    toolDescription: string;
    inputSchema: Record<string, unknown>;
}

/** Runs one forced tool call and returns its raw input. Callers validate the shape. */
export type RunToolCall = (request: ToolCallRequest) => Promise<unknown>;

interface PendingRequest {
    resolve: (value: { status: number; body: unknown }) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

/**
 * Keeps one `omp auth-gateway stdio` child, which answers model requests with
 * the user's own OMP logins. The gateway ignores `response_format`, so JSON
 * results use a forced tool call with a strict input schema.
 */
export class OmpGateway {
    private child: ChildProcessWithoutNullStreams | null = null;
    private readonly pending = new Map<number, PendingRequest>();
    private nextId = 1;
    private idleTimer: NodeJS.Timeout | undefined;

    runToolCall: RunToolCall = async (request) => {
        const { status, body } = await this.request('/v1/messages', {
            model: request.model,
            max_tokens: MAX_TOKENS,
            system: request.system,
            messages: [{ role: 'user', content: request.user }],
            tools: [{
                name: request.toolName,
                description: request.toolDescription,
                strict: true,
                input_schema: request.inputSchema,
            }],
            tool_choice: { type: 'tool', name: request.toolName },
        });
        if (status !== 200) {
            throw new Error(`OMP gateway answered ${status}: ${JSON.stringify(body).slice(0, 300)}`);
        }
        const toolUse = toolMessageSchema.parse(body).content.find((part) => part.type === 'tool_use');
        if (!toolUse) {
            throw new Error('OMP gateway returned no tool call');
        }
        return toolUse.input;
    };

    async request(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
        const child = this.ensureChild();
        const id = this.nextId++;
        this.touchIdleTimer();
        const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: unknown }>();
        const timer = setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`OMP gateway request timed out after ${REQUEST_TIMEOUT_MS} ms`));
        }, REQUEST_TIMEOUT_MS);
        this.pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ id, path, body })}\n`);
        return await promise;
    }

    close(): void {
        clearTimeout(this.idleTimer);
        this.child?.stdin.end();
        this.child = null;
    }

    private ensureChild(): ChildProcessWithoutNullStreams {
        if (this.child) return this.child;
        const env = process.env;
        const child = spawn(resolveOmpBinary(env, homedir()), ['auth-gateway', 'stdio'], {
            env: augmentedPathEnv(env, homedir()),
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));
        child.stderr.on('data', (chunk: Buffer) => logger.debug(`[voice] gateway: ${chunk.toString().trim()}`));
        child.stdin.on('error', (error) => this.onExit(child, error));
        child.on('error', (error) => this.onExit(child, error));
        child.on('exit', (code) => this.onExit(child, new Error(`OMP gateway exited with code ${code}`)));
        this.child = child;
        return child;
    }

    private onLine(line: string): void {
        let payload: unknown;
        try {
            payload = JSON.parse(line);
        } catch {
            return;
        }
        const parsed = responseSchema.safeParse(payload);
        // The first line is `{"ready":true,...}`, which carries no id.
        if (!parsed.success) return;
        const request = this.pending.get(parsed.data.id);
        if (!request) return;
        this.pending.delete(parsed.data.id);
        clearTimeout(request.timer);
        request.resolve({ status: parsed.data.status, body: parsed.data.body });
    }

    private onExit(child: ChildProcessWithoutNullStreams, error: Error): void {
        if (this.child !== child) return;
        this.child = null;
        for (const request of this.pending.values()) {
            clearTimeout(request.timer);
            request.reject(error);
        }
        this.pending.clear();
    }

    private touchIdleTimer(): void {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this.close(), IDLE_SHUTDOWN_MS);
        this.idleTimer.unref();
    }
}
