/**
 * 文件：content-slots.ts
 * 职责：母版书签槽位的候选正文。生成不覆盖已选定稿，选用或手写后才成为导出和预览用的正文。
 */
import type { ProjectStore } from './db';
import type { TenderEnv } from './env';
import { flattenOutline, proposeSectionOptions, type GenerateSectionsDeps } from './generate-sections-step';
import type { RagflowClient } from './ragflow';
import { TenderHttpError, type BidDeliverable, type ContentSlotState, type OutlineNode } from './types';

export interface SlotView {
  slotKey: string;
  sectionId: string;
  title: string;
  status: ContentSlotState['status'];
  candidates: Array<{ candidateId: string; markdown: string }>;
  selectedMarkdown?: string;
}

export function slotViews(deliverable: BidDeliverable, outline: OutlineNode[] | undefined, projectId: string): SlotView[] {
  const stored = new Map((deliverable.contentSlots ?? []).map((slot) => [slot.slotKey, slot]));
  const titles = new Map(flattenOutline(outline ?? [], projectId).map((section) => [section.id, section.title]));
  return (deliverable.templateSpec?.slots ?? []).flatMap((slot) => {
    if (slot.targetType !== 'bookmark' || !slot.mappedSectionId) {
      return [];
    }
    const saved = stored.get(slot.slotKey);
    return [{
      slotKey: slot.slotKey,
      sectionId: slot.mappedSectionId,
      title: titles.get(slot.mappedSectionId) || saved?.title || slot.slotKey,
      status: saved?.status ?? 'empty',
      candidates: saved?.candidates ?? [],
      selectedMarkdown: saved?.selectedMarkdown,
    }];
  });
}

export function contentSignature(slots: SlotView[]): string {
  return slots.map((slot) => `${slot.slotKey}:${slot.status}:${slot.selectedMarkdown?.length ?? 0}`).join('|');
}

export function withCandidates(
  previous: ContentSlotState | undefined,
  base: { slotKey: string; sectionId: string; title: string },
  candidates: Array<{ candidateId: string; markdown: string }>,
): ContentSlotState {
  const kept = previous?.selectedMarkdown && previous.selectedMarkdown.trim() !== ''
    ? {
        status: 'selected' as const,
        selectedCandidateId: previous.selectedCandidateId,
        selectedMarkdown: previous.selectedMarkdown,
      }
    : { status: 'choosing' as const, selectedCandidateId: undefined, selectedMarkdown: undefined };
  return {
    slotKey: base.slotKey,
    sectionId: base.sectionId,
    title: base.title,
    candidates,
    ...kept,
  };
}

export function chooseCandidate(slot: ContentSlotState, candidateId: string): ContentSlotState {
  const hit = slot.candidates.find((item) => item.candidateId === candidateId);
  if (!hit) {
    throw new TenderHttpError('没有找到这条候选。', 404, 'CANDIDATE_NOT_FOUND');
  }
  return {
    ...slot,
    status: 'selected',
    selectedCandidateId: candidateId,
    selectedMarkdown: hit.markdown,
  };
}

export function writeSlot(slot: ContentSlotState, markdown: string): ContentSlotState {
  const text = markdown.trim();
  if (text === '') {
    throw new TenderHttpError('手写内容不能为空。', 400, 'SLOT_TEXT_EMPTY');
  }
  return {
    ...slot,
    status: 'selected',
    selectedCandidateId: undefined,
    selectedMarkdown: text,
  };
}

export function selectedSlotDrafts(deliverables: BidDeliverable[] | undefined): Map<string, string> {
  const drafts = new Map<string, string>();
  for (const item of deliverables ?? []) {
    for (const slot of item.contentSlots ?? []) {
      const text = slot.selectedMarkdown?.trim() ?? '';
      if (text !== '') {
        drafts.set(slot.sectionId, text);
      }
    }
  }
  return drafts;
}

function remember(slots: ContentSlotState[] | undefined, next: ContentSlotState): ContentSlotState[] {
  const rest = (slots ?? []).filter((item) => item.slotKey !== next.slotKey);
  return [...rest, next];
}

export async function generateSlotCandidates(
  input: { tenderId: string; deliverableId: string; slotKey: string },
  deps: { projects: ProjectStore; env: TenderEnv; ragflow: Pick<RagflowClient, 'listDatasets' | 'retrieve'> },
): Promise<SlotView> {
  const project = await deps.projects.get(input.tenderId);
  const deliverable = project?.tenderSpecJson.deliverables?.find((item) => item.deliverableId === input.deliverableId);
  const view = deliverable ? slotViews(deliverable, project?.tenderSpecJson.bidOutline, input.tenderId) : [];
  const slot = view.find((item) => item.slotKey === input.slotKey);
  const section = flattenOutline(project?.tenderSpecJson.bidOutline ?? [], input.tenderId)
    .find((item) => item.id === slot?.sectionId);
  if (!project || !deliverable || !slot || !section) {
    throw new TenderHttpError('没有找到这个可填写的位置。', 404, 'SLOT_NOT_FOUND');
  }
  const texts = await proposeSectionOptions(project.tenderSpecJson, section, deps as unknown as GenerateSectionsDeps);
  if (texts.length === 0) {
    throw new TenderHttpError('没有生成出可选用的正文。', 502, 'CANDIDATES_EMPTY');
  }
  const previous = (deliverable.contentSlots ?? []).find((item) => item.slotKey === slot.slotKey);
  const next = withCandidates(previous, slot, texts.map((markdown) => ({
    candidateId: `cand_${Math.random().toString(36).slice(2, 10)}`,
    markdown,
  })));
  const saved = await deps.projects.saveContentSlots(input.tenderId, input.deliverableId, remember(deliverable.contentSlots, next));
  if (!saved) {
    throw new TenderHttpError('候选正文没有保存。', 409, 'SLOT_NOT_SAVED');
  }
  return {
    slotKey: next.slotKey,
    sectionId: next.sectionId,
    title: next.title,
    status: next.status,
    candidates: next.candidates,
    selectedMarkdown: next.selectedMarkdown,
  };
}

export async function selectSlotCandidate(
  input: { tenderId: string; deliverableId: string; slotKey: string; candidateId: string },
  projects: ProjectStore,
): Promise<void> {
  const project = await projects.get(input.tenderId);
  const deliverable = project?.tenderSpecJson.deliverables?.find((item) => item.deliverableId === input.deliverableId);
  const current = deliverable?.contentSlots?.find((item) => item.slotKey === input.slotKey);
  if (!deliverable || !current) {
    throw new TenderHttpError('还没有候选可以选用。', 404, 'CANDIDATE_NOT_FOUND');
  }
  const next = chooseCandidate(current, input.candidateId);
  const saved = await projects.saveContentSlots(input.tenderId, input.deliverableId, remember(deliverable.contentSlots, next));
  if (!saved) {
    throw new TenderHttpError('选用结果没有保存。', 409, 'SLOT_NOT_SAVED');
  }
}

export async function saveSlotText(
  input: { tenderId: string; deliverableId: string; slotKey: string; markdown: string },
  projects: ProjectStore,
): Promise<void> {
  const project = await projects.get(input.tenderId);
  const deliverable = project?.tenderSpecJson.deliverables?.find((item) => item.deliverableId === input.deliverableId);
  const view = deliverable ? slotViews(deliverable, project?.tenderSpecJson.bidOutline, input.tenderId) : [];
  const slot = view.find((item) => item.slotKey === input.slotKey);
  if (!deliverable || !slot) {
    throw new TenderHttpError('没有找到这个可填写的位置。', 404, 'SLOT_NOT_FOUND');
  }
  const previous = (deliverable.contentSlots ?? []).find((item) => item.slotKey === slot.slotKey) ?? {
    slotKey: slot.slotKey,
    sectionId: slot.sectionId,
    title: slot.title,
    status: 'empty' as const,
    candidates: [],
  };
  const next = writeSlot(previous, input.markdown);
  const saved = await projects.saveContentSlots(input.tenderId, input.deliverableId, remember(deliverable.contentSlots, next));
  if (!saved) {
    throw new TenderHttpError('手写内容没有保存。', 409, 'SLOT_NOT_SAVED');
  }
}
