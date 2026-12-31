import type { Server } from 'node:http';
import { collectOmpModels } from '@/omp/ompModels';
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import { logger } from '@/ui/logger';
import { ChatIndex } from './chatIndex';
import { HappyChats, type SessionKey } from './happyChats';
import { OmpGateway } from './ompGateway';
import { Speaker } from './speech';
import { transcribe } from './transcribe';
import { ensureVoiceConfig, loadReplies, readOpenAiKey, readVoiceConfig, saveReplies, voiceServerUrls } from './voiceConfig';
import { startVoiceServer } from './voiceServer';
import { VoiceService } from './voiceService';

export interface VoiceControlDeps {
    token: string;
    keyFor: (happySessionId: string) => SessionKey | undefined;
    spawn: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
    resume: (happySessionId: string) => Promise<SpawnSessionResult>;
    callSessionRpc: (happySessionId: string, key: SessionKey, method: string, params: unknown) => Promise<unknown>;
}

/** What the phone needs to reach the voice server. Sent over the encrypted machine RPC. */
export interface VoiceSetup {
    urls: string[];
    key: string;
    canTranscribe: boolean;
    /** Voices from the user's OpenAI account, next to the built-in ones that the app knows. */
    describedVoices: { id: string; name: string }[];
}

/** Headset voice control inside the daemon. Off until the phone asks for its setup once. */
export class VoiceControl {
    private readonly gateway = new OmpGateway();
    private readonly busy = new Set<string>();
    private readonly speaker = new Speaker({ apiKey: () => readOpenAiKey(ensureVoiceConfig()) });
    private readonly service: VoiceService;
    private chatIndex: ChatIndex | null = null;
    private server: Promise<Server> | null = null;

    constructor(deps: VoiceControlDeps) {
        const chats = new HappyChats(deps.token, deps.keyFor);
        this.service = new VoiceService({
            listChats: () => chats.list(),
            index: async () => (this.chatIndex ??= await ChatIndex.open()),
            runToolCall: this.gateway.runToolCall,
            listModels: async () => (await collectOmpModels()).models,
            spawn: deps.spawn,
            resume: deps.resume,
            send: (chat, text, meta) => chats.send(chat, text, meta),
            setModel: async (chat, model, makeDefault) => {
                await deps.callSessionRpc(chat.happySessionId, chat.key, 'set-model', { model, makeDefault });
            },
            pendingQuestion: (chat) => chats.pendingQuestion(chat),
            answerQuestion: async (chat, id, answers) => {
                await deps.callSessionRpc(chat.happySessionId, chat.key, 'permission', { id, approved: true, decision: 'approved', updatedInput: { answers } });
            },
            isBusy: (happySessionId) => this.busy.has(happySessionId),
            loadReplies,
            saveReplies,
        });
    }

    /** Starts the server when the phone has set voice control up before. */
    async startIfConfigured(): Promise<void> {
        if (readVoiceConfig()) await this.start();
    }

    async setup(): Promise<VoiceSetup> {
        const config = ensureVoiceConfig();
        await this.start();
        return {
            urls: voiceServerUrls(config.port),
            key: config.key,
            canTranscribe: readOpenAiKey(config) !== null,
            describedVoices: (await this.speaker.describedVoices()).map(({ id, name }) => ({ id, name })),
        };
    }

    onRunState(happySessionId: string, running: boolean): void {
        if (running) {
            this.busy.add(happySessionId);
            return;
        }
        this.busy.delete(happySessionId);
        this.service.onRunFinished(happySessionId);
    }

    onSessionExit(happySessionId: string): void {
        this.busy.delete(happySessionId);
    }

    async stop(): Promise<void> {
        this.service.close();
        this.gateway.close();
        const server = await this.server?.catch(() => null);
        server?.close();
        server?.closeAllConnections();
    }

    private async start(): Promise<void> {
        if (!this.server) {
            const config = ensureVoiceConfig();
            this.server = startVoiceServer({
                key: Buffer.from(config.key, 'base64'),
                port: config.port,
                service: this.service,
                canTranscribe: () => readOpenAiKey(ensureVoiceConfig()) !== null,
                transcribe: async (audio, keywords) => {
                    const apiKey = readOpenAiKey(ensureVoiceConfig());
                    if (!apiKey) throw new Error('No OpenAI key is set up on the workstation');
                    return await transcribe({ apiKey, audio, keywords });
                },
                speak: (...options) => this.speaker.speak(...options),
            });
            this.server.catch((error: unknown) => {
                logger.debug('[voice] Server did not start', error);
                this.server = null;
            });
        }
        await this.server;
    }
}
