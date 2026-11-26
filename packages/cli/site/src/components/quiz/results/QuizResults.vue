<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import type { QuizResults, QuizAnswer } from '@/components/quiz/types';
import QuizResultsFooter from './QuizResultsFooter.vue';

const props = defineProps<{
  results: QuizResults;
  conceptSlug?: string;
  topicSlug?: string;
  queueContext?: {
    currentGroup: number;
    totalGroups: number;
    isLast: boolean;
  };
}>();

const progressHint = ref('');

/** 交卷后把成绩折算成进度，写回 state.json */
async function reportProgress(): Promise<void> {
  const slug = props.conceptSlug;
  if (!slug) return;
  const total = props.results.total ?? 0;
  if (!total) return;
  const ratio = (props.results.score ?? 0) / total;

  let delta: Record<string, unknown>;
  if (ratio >= 0.8) {
    delta = { confidence: 0.12, practice_count: 1, status: 'in_progress', touch: 'practice' };
  } else if (ratio >= 0.5) {
    delta = { confidence: 0.05, practice_count: 1, status: 'needs_practice', touch: 'practice' };
  } else {
    delta = { confidence: 0, practice_count: 0, status: 'needs_practice' };
  }

  try {
    const resp = await fetch('/api/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'progress',
        topicSlug: props.topicSlug || 'cybersecurity',
        conceptSlug: slug,
        delta,
      }),
    });
    const data = await resp.json();
    if (resp.ok && data.ok) {
      progressHint.value = `进度已更新：信心 ${data.before.confidence} → ${data.after.confidence} · 练习次数 ${data.before.practice_count} → ${data.after.practice_count}`;
    } else {
      progressHint.value = `进度未更新：${data.error ?? resp.status}`;
    }
  } catch (err) {
    progressHint.value = `进度未更新：${String(err).slice(0, 100)}`;
  }
}

watch(
  () => props.results,
  () => {
    void reportProgress();
  },
  { immediate: true },
);

const emit = defineEmits<{
  retry: [];
  close: [];
  'next-group': [];
}>();

const { t } = useI18n();

function formatAnswer(answer: QuizAnswer): string {
  if (answer === true) return t('quiz.true');
  if (answer === false) return t('quiz.false');
  if (answer === null || answer === '') return '—';
  if (Array.isArray(answer)) return answer.join(', ');
  return String(answer);
}
</script>

<template>
  <div class="flex h-full flex-col">
    <!-- Score header -->
    <div class="border-b border-(--color-divider) px-6 py-6 text-center">
      <p class="mb-1 text-xs font-medium uppercase tracking-wide text-text-3">
        {{ t('quiz.complete') }}
      </p>
      <p class="text-4xl font-bold text-brand-2">{{ results.score }} / {{ results.total }}</p>
      <p v-if="progressHint" class="text-xs mt-1 text-(--color-text-3)">{{ progressHint }}</p>
      <p class="mt-1 text-lg text-text-2">{{ results.percentage }}%</p>
    </div>

    <!-- Per-question results -->
    <div class="flex-1 overflow-y-auto px-6 py-4 space-y-4">
      <div
        v-for="result in results.results"
        :key="result.question.id"
        class="rounded-lg border px-4 py-3"
        :class="
          result.correct === null
            ? 'border-(--color-divider)'
            : result.correct
              ? 'quiz-result-correct'
              : 'quiz-result-incorrect bg-brand-soft'
        "
      >
        <!-- Question header: index + status icon -->
        <div class="mb-2 flex items-start gap-2">
          <span class="mt-0.5 shrink-0 text-sm font-bold">
            <span v-if="result.correct === true" class="text-mastered">✓</span>
            <span v-else-if="result.correct === false" class="text-brand-2">✗</span>
            <span v-else class="text-text-3">○</span>
          </span>
          <p
            class="flex-1 whitespace-pre-wrap break-words text-sm font-medium leading-relaxed text-text-1"
          >
            {{ result.question.prompt }}
          </p>
        </div>

        <!-- Answers + explanation -->
        <div class="ml-6 space-y-1.5 text-xs">
          <!-- Correct: show user's answer -->
          <div v-if="result.correct === true" class="text-mastered">
            {{ t('quiz.correct') }}
          </div>

          <!-- Incorrect: show user's wrong answer + correct answer -->
          <template v-else-if="result.correct === false">
            <div class="whitespace-pre-wrap break-words text-text-2">
              <span class="text-text-3">{{ t('quiz.yourAnswer') }}:</span>
              {{ formatAnswer(result.userAnswer) }}
            </div>
            <div class="whitespace-pre-wrap break-words text-text-2">
              <span class="text-text-3">{{ t('quiz.correctAnswer') }}:</span>
              {{ formatAnswer(result.question.answer) }}
            </div>
          </template>

          <!-- ai_only: show user's answer as reference -->
          <template v-else>
            <div
              v-if="result.userAnswer !== null && result.userAnswer !== ''"
              class="whitespace-pre-wrap break-words text-text-2"
            >
              <span class="text-text-3">{{ t('quiz.yourAnswer') }}:</span>
              {{ formatAnswer(result.userAnswer) }}
            </div>
            <div class="whitespace-pre-wrap break-words text-text-2">
              <span class="text-text-3">{{ t('quiz.referenceAnswer') }}:</span>
              {{ formatAnswer(result.question.answer) }}
            </div>
            <p class="text-text-3 italic">{{ t('quiz.manualEvaluation') }}</p>
          </template>

          <!-- Explanation (all types) -->
          <div
            v-if="result.question.explanation"
            class="whitespace-pre-wrap break-words pt-1 text-text-3"
          >
            {{ result.question.explanation }}
          </div>
        </div>
      </div>
    </div>

    <QuizResultsFooter
      v-if="props.queueContext"
      mode="queue"
      :is-last-group="props.queueContext.isLast"
      @retry="emit('retry')"
      @next-group="emit('next-group')"
    />
    <QuizResultsFooter v-else mode="single" @retry="emit('retry')" @close="emit('close')" />
  </div>
</template>

<style scoped>
.quiz-result-correct {
  border-color: rgb(var(--color-mastered-rgb) / 0.3);
  background-color: rgb(var(--color-mastered-rgb) / 0.05);
}

.quiz-result-incorrect {
  border-color: rgb(var(--color-brand-2-rgb) / 0.3);
}
</style>
