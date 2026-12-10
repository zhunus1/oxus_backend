import type { Prisma } from "generated/prisma/client";
import { calculatorQuestionnaire } from "./calculator-questionnaire";

const questions = Object.values(calculatorQuestionnaire.questionnaires).flat();
const cityOptions = questions.find(question => question.id === "city")!.options;

function questionTexts(id: "city" | "grade") {
  return [...new Set(questions.filter(question => question.id === id).flatMap(question => Object.values(question.text)))];
}

function answerPath(id: "city" | "grade") {
  const legacyQuestions = questionTexts(id).flatMap(text => [`@.questionText == ${JSON.stringify(text)}`, `@.question == ${JSON.stringify(text)}`]);
  return `$.answers[*] ? (@.questionId == "${id}" || ((!exists(@.questionId) || @.questionId == null || @.questionId == "") && (${legacyQuestions.join(" || ")})))`;
}

// Older calculator submissions contain localized question/answer snapshots without IDs.
export const CITY_ANSWER_JSON_PATH = answerPath("city");
export const GRADE_ANSWER_JSON_PATH = answerPath("grade");
export const CITY_OPTION_LABELS = Object.fromEntries(cityOptions.filter(option => option.id !== "other").map(option => [option.id, option.label]));

const cityQuestionTexts = new Set<string>(questionTexts("city"));

export function leadCityFromSubmission(submission?: { rawPayload: Prisma.JsonValue; normalizedPayload: Prisma.JsonValue | null }) {
  if (!submission) return null;
  const raw = submission.rawPayload as Prisma.JsonObject | null;
  const normalized = submission.normalizedPayload as Prisma.JsonObject | null;
  const questionnaire = normalized?.questionnaire as Prisma.JsonObject | null;
  const findCity = (answers: Prisma.JsonValue | undefined) =>
    Array.isArray(answers)
      ? answers.find(answer => {
          if (!answer || typeof answer !== "object" || Array.isArray(answer)) return false;
          if (answer.questionId === "city") return true;
          return (
            (answer.questionId == null || answer.questionId === "") && [answer.questionText, answer.question].some(text => typeof text === "string" && cityQuestionTexts.has(text))
          );
        })
      : undefined;
  return leadCityFromAnswer(findCity(questionnaire?.answers) ?? findCity(raw?.answers) ?? null, (raw?.locale ?? normalized?.preferredLanguage) === "kk" ? "kk" : "ru");
}

export function leadCityFromAnswer(answer: Prisma.JsonValue | null, locale: string | null): string | null {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
  for (const field of ["freeText", "answerText", "answer"]) {
    const value = answer[field];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const optionId = Array.isArray(answer.optionIds) ? answer.optionIds[0] : answer.optionId;
  return typeof optionId === "string" && Object.hasOwn(CITY_OPTION_LABELS, optionId) ? CITY_OPTION_LABELS[optionId][locale === "kk" ? "kk" : "ru"] : null;
}

export function leadGradeFromAnswer(grade: Prisma.JsonValue | null, answer: Prisma.JsonValue | null, locale: string | null) {
  if (typeof grade === "number" && Number.isInteger(grade) && grade > 0 && grade <= 12) return locale === "kk" ? `${grade}-сынып` : `${grade} класс`;
  if (typeof grade === "string" && grade.trim()) return grade.trim();
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
  const optionId = Array.isArray(answer.optionIds) ? answer.optionIds[0] : answer.optionId;
  if (typeof optionId === "string" && /^\d{1,2}$/.test(optionId)) return locale === "kk" ? `${optionId}-сынып` : `${optionId} класс`;
  for (const value of [answer.freeText, answer.answerText, answer.answer]) if (typeof value === "string" && value.trim()) return value.trim();
  const labels = {
    "8-or-below": { ru: "8 класс или младше", kk: "8-сынып немесе одан төмен" },
    "11-12": { ru: "11/12 класс", kk: "11/12-сынып" },
    graduated: { ru: "Окончил(а) школу", kk: "Мектепті бітірді" },
  };
  return typeof optionId === "string" && Object.hasOwn(labels, optionId) ? labels[optionId as keyof typeof labels][locale === "kk" ? "kk" : "ru"] : null;
}
