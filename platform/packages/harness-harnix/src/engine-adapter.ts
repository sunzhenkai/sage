import {
  sha256Digest,
  type CheckpointCandidate,
} from '@sage/agent-contracts';
import {
  preflightEngineAdapter,
  type EngineAdapter,
  type EngineAdapterRunInput,
  type KernelCallbackPayload,
} from '@sage/agent-lib';

export interface HarnixEngineResult {
  readonly outcome: 'COMPLETED' | 'CANCELLED';
  readonly output: KernelCallbackPayload;
  readonly modelReceiptRef: string;
  readonly contextReceiptRef: string;
  readonly effectReceiptRef?: string;
  readonly artifactRef?: string;
  readonly checkpointCandidate: CheckpointCandidate;
}

/**
 * Canonical Harnix EngineAdapter boundary. The adapter owns no provider,
 * Tool runtime, Artifact store, checkpoint sealer, Grant, budget, or Receipt
 * writer; all observable operations are delegated to Kernel-owned callbacks.
 */
export class HarnixEngineAdapter implements EngineAdapter<HarnixEngineResult> {
  readonly engineId = 'harnix';
  readonly engineCodec = 'harnix@0.1.0';
  readonly runtimeContractMajor = 1;
  readonly requiredCallbacks = ['model', 'context', 'tool', 'artifact', 'cancellation', 'checkpoint_candidate'] as const;

  async run(input: EngineAdapterRunInput): Promise<HarnixEngineResult> {
    const preflight = preflightEngineAdapter(input.spec, this, input.callbacks);
    if (preflight.status === 'rejected') {
      throw new Error(preflight.code === 'ENGINE_ID_MISMATCH'
        ? 'HARNIX_ENGINE_ID_MISMATCH'
        : `HARNIX_ENGINE_CALLBACK_MISSING:${preflight.missing?.join(',') ?? 'unknown'}`);
    }
    if (input.checkpoint !== undefined && (
      input.checkpoint.specDigest !== input.spec.specDigest
      || input.checkpoint.engineCodec !== this.engineCodec
      || input.checkpoint.runtimeContractMajor !== this.runtimeContractMajor
    )) {
      throw new Error('HARNIX_CHECKPOINT_INCOMPATIBLE');
    }
    if (input.spec.skillRefs.length > 0) throw new Error('HARNIX_SKILL_CALLBACK_UNAVAILABLE');
    if (input.callbacks.cancellation!.check().cancelled) {
      throw new Error('HARNIX_EXECUTION_CANCELLED');
    }

    const context = await input.callbacks.context!.invoke({
      actionId: `${input.envelope.invocationId}:context:1`,
      invocationId: input.envelope.invocationId,
      specDigest: input.envelope.specDigest,
      contextPlanRef: input.spec.contextPlanRef,
      allowedSourceRefs: [],
    });
    if (input.callbacks.cancellation!.check().cancelled) throw new Error('HARNIX_EXECUTION_CANCELLED');

    const model = await input.callbacks.model!.invoke({
      actionId: `${input.envelope.invocationId}:model:1`,
      invocationId: input.envelope.invocationId,
      specDigest: input.envelope.specDigest,
      modelRouteRef: input.spec.modelRouteRef,
      input: { goalRef: input.spec.goalRef, contextReceiptRef: context.contextReceiptRef },
    });
    if (input.callbacks.cancellation!.check().cancelled) throw new Error('HARNIX_EXECUTION_CANCELLED');

    const toolRef = typeof model.output.toolRef === 'string' ? model.output.toolRef : undefined;
    const tool = toolRef === undefined ? undefined : await input.callbacks.tool!.invoke({
      actionId: `${input.envelope.invocationId}:tool:1`,
      invocationId: input.envelope.invocationId,
      specDigest: input.envelope.specDigest,
      capabilityGrantRef: input.spec.capabilityGrantRef,
      toolRef,
      input: typeof model.output.toolInput === 'string' ? { value: model.output.toolInput } : {},
    });
    if (input.callbacks.cancellation!.check().cancelled) throw new Error('HARNIX_EXECUTION_CANCELLED');

    const output = tool?.output ?? model.output;
    const artifactBody = typeof output.artifactBody === 'string' ? output.artifactBody : undefined;
    const artifact = artifactBody === undefined ? undefined : await input.callbacks.artifact!.put({
      actionId: `${input.envelope.invocationId}:artifact:1`,
      invocationId: input.envelope.invocationId,
      specDigest: input.envelope.specDigest,
      mediaType: typeof output.mediaType === 'string' ? output.mediaType : 'text/plain',
      body: artifactBody,
    });

    const receiptRefs = [
      context.contextReceiptRef,
      model.modelReceiptRef,
      ...(tool?.effectReceiptRef === undefined ? [] : [tool.effectReceiptRef]),
    ].sort();
    const candidateBody = {
      schemaVersion: '1' as const,
      taskId: input.envelope.taskId,
      runId: input.envelope.runId,
      attemptId: input.envelope.attemptId,
      specDigest: input.envelope.specDigest,
      sequence: (input.checkpoint?.sequence ?? 0) + 1,
      state: {
        schemaVersion: '1' as const,
        ...(typeof output.text === 'string' ? { currentIntent: output.text.slice(0, 4_096) } : {}),
        observationRefs: [model.observationRef, ...(tool === undefined ? [] : [tool.observationRef])].sort(),
        receiptRefs,
        ...(artifact === undefined ? {} : { outputDraftRef: artifact.artifactRef }),
      },
      engineCodec: this.engineCodec,
      runtimeContractMajor: this.runtimeContractMajor,
      receiptRefs,
    };
    const candidate: CheckpointCandidate = { ...candidateBody, candidateDigest: sha256Digest(candidateBody) };
    const submission = await input.callbacks.checkpointCandidate!.submit(candidate);
    if (submission.status === 'rejected') {
      throw new Error(`HARNIX_CHECKPOINT_CANDIDATE_REJECTED:${submission.code}`);
    }

    return {
      outcome: 'COMPLETED',
      output,
      contextReceiptRef: context.contextReceiptRef,
      modelReceiptRef: model.modelReceiptRef,
      ...(tool?.effectReceiptRef === undefined ? {} : { effectReceiptRef: tool.effectReceiptRef }),
      ...(artifact === undefined ? {} : { artifactRef: artifact.artifactRef }),
      checkpointCandidate: submission.candidate,
    };
  }
}

export const harnixEngineAdapterFactory = {
  id: 'harnix',
  canonicalContractMajor: 1 as const,
  create: () => new HarnixEngineAdapter(),
  normalizeResult: (result: unknown) => {
    const harnixResult = result as HarnixEngineResult;
    return {
      outcome: harnixResult.outcome,
      receiptRefs: [
        harnixResult.contextReceiptRef,
        harnixResult.modelReceiptRef,
        ...(harnixResult.effectReceiptRef === undefined ? [] : [harnixResult.effectReceiptRef]),
      ].sort(),
      artifactRefs: harnixResult.artifactRef === undefined ? [] : [harnixResult.artifactRef],
      checkpointCandidate: harnixResult.checkpointCandidate,
    };
  },
  normalizeError: (error: unknown) => {
    const code = (error instanceof Error ? error.message : String(error)).split(':', 1)[0] ?? '';
    const mapped: Record<
      string,
      | 'ENGINE_ID_MISMATCH'
      | 'ENGINE_CALLBACK_MISSING'
      | 'ENGINE_EXECUTION_CANCELLED'
      | 'ENGINE_BOUND_EXCEEDED'
      | 'ENGINE_CHECKPOINT_CANDIDATE_REJECTED'
      | 'ENGINE_CHECKPOINT_INCOMPATIBLE'
      | 'ENGINE_FAILURE'
    > = {
      HARNIX_ENGINE_ID_MISMATCH: 'ENGINE_ID_MISMATCH',
      HARNIX_ENGINE_CALLBACK_MISSING: 'ENGINE_CALLBACK_MISSING',
      HARNIX_EXECUTION_CANCELLED: 'ENGINE_EXECUTION_CANCELLED',
      ENGINE_BOUND_EXCEEDED: 'ENGINE_BOUND_EXCEEDED',
      HARNIX_CHECKPOINT_CANDIDATE_REJECTED: 'ENGINE_CHECKPOINT_CANDIDATE_REJECTED',
      HARNIX_CHECKPOINT_INCOMPATIBLE: 'ENGINE_CHECKPOINT_INCOMPATIBLE',
    };
    return mapped[code] ?? 'ENGINE_FAILURE';
  },
};
