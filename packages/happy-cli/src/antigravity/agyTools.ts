/** Shows Antigravity's tools with the cards the app already has for the same kind of work. */

import { z } from 'zod';

export type AppTool = { name: string; input: Record<string, unknown> };

const editSchema = z.object({ Target: z.string(), Replacement: z.string() })
  .transform(({ Target, Replacement }) => ({ old_string: Target, new_string: Replacement }));
const stepsSchema = z.array(z.object({ title: z.string(), status: z.string() }));
const questionsSchema = z.array(z.object({ question: z.string(), options: z.array(z.string()).default([]) }));

export function appTool(name: string, args: Record<string, unknown>): AppTool {
  const file_path = args.Path;
  switch (name) {
    case 'run_command':
      return { name: 'Bash', input: { command: args.CommandLine, description: args.toolSummary } };
    case 'read_file':
      return { name: 'Read', input: { file_path } };
    case 'write_file':
      return { name: 'Write', input: { file_path, content: args.Content } };
    case 'edit_file': {
      const edits = z.array(editSchema).safeParse(args.Edits).data;
      return edits
        ? { name: 'MultiEdit', input: { file_path, edits } }
        : { name: 'Edit', input: { file_path, ...editSchema.safeParse(args).data } };
    }
    case 'search_web':
      return { name: 'WebSearch', input: { query: args.query } };
    case 'update_steps': {
      const steps = stepsSchema.safeParse(args.steps).data ?? [];
      return { name: 'TodoWrite', input: { todos: steps.map(({ title, status }) => ({ content: title, status: status === 'done' || status === 'skipped' ? 'completed' : status })) } };
    }
    default: {
      const title = [args.toolSummary, args.Action, args.Url, args.query, file_path].find((value) => typeof value === 'string');
      const verb = name.replace(/_/g, ' ');
      return { name: 'AntigravityStep', input: { verb: verb.charAt(0).toUpperCase() + verb.slice(1), title: title ?? '' } };
    }
  }
}

/** `agy` cannot wait for an answer in this mode, so a question is shown as text and answered with the next message. */
export function questionText(args: Record<string, unknown>): string | null {
  const questions = questionsSchema.safeParse(args.questions).data;
  if (!questions?.length) return null;
  return questions.map(({ question, options }) => [`**${question}**`, ...options.map((option) => `- ${option}`)].join('\n')).join('\n\n');
}
