# Lesson draft judged by three readers and an editor

**For:** schools, training companies and publishers that get lesson drafts from several authors and want to give each of them good feedback.

The lessons and the school guide in this sample are made up.

## The problem

What an author hears about a draft depends on who reads it. There is no single right answer to "is this a good lesson?", so one score from one reader hides the real questions: did somebody check the facts, and does a beginner understand the words?

## What this does

1. A draft arrives as a file. Its text is read exactly as it is.
2. With the title and the goal it states, the workflow finds **what your school wrote about this topic**: the goal and the facts. It adds your rules for writing.
3. **Three judges answer the same questions** with yes, no, does not apply or cannot tell: one reads as a teacher, one as a learner, one as an expert. None of them sees what the others said. Each is asked for words copied from the lesson, and code checks that the words are there: an answer whose words are not in the lesson does not count. A judge can still say yes without any words. The judge step lets that through, so the step that writes the feedback weighs it: such a yes is not taken for one, no praise is built on it, and the editor reads which judge gave it.
4. **Code puts the answers side by side.** Where they differ, where only one could tell, or where none could, an editor sees all three answers with their reasons and settles it. What the editor leaves empty stays out of the feedback. Where two give the same answer and the third cannot tell, nothing is asked: the point stands on the two, and the editor reads which judge could not answer.
5. The feedback is written from what was decided: what works, and at most five suggestions, each about one question and with the words of the lesson it is about.
6. **The editor approves it, changes it or rejects it, for every draft.** Only then is it put beside the draft.

The differences are kept in the feedback with what the editor made of them, so nobody has to guess later why something was said.

## Why agreement is not enough

Three judges can be wrong together. One of the made-up lessons says that the Moon is 200,000 kilometres away, and it is about 384,400. The school guide says nothing about the distance, so all three judges are content. That is why the editor reads the lesson when they agree, too, and sees which of your documents it was held against.

## Where a person is asked

| When | Who | What they decide |
| --- | --- | --- |
| The judges see a question differently, only one of them can answer it, or none can | editor | yes, no or does not apply, for each of them |
| The feedback is written | editor | whether the author gets it; they can change every word |
| The file has no text, as a photo | editor | they read it themselves |
| The school has no document on the topic | editor | whether it is judged all the same; the question about the facts then stays out of the feedback |
| The very same text got feedback before | editor | whether it gets a second one |

## What it never does

- It gives no score and no grade, and it says nothing about the author.
- It does not rewrite the lesson.
- It sends the author nothing that the editor did not approve.
- It never says "all agreed" when they did not.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `courses` | putting the approved feedback beside the draft | write, once for each run |

Your documents go into the knowledge base **School guide** on the Knowledge screen. Give a document on a topic the tag `goals`, and your rules for writing the tag `style`. The sample has two topics and one page of rules.

## What you can tune

- **The questions**, under `checks` in `workflow.yaml`. They are written once, and all three judges get them. Ask so that "yes" is good, and ask one thing at a time.
- **The eyes**: `as` on each judge. An expert, a parent, somebody who reads in a second language.
- The model of each judge. Two judges on the same model tend to make the same mistakes, so one of them should run on another.
- How many suggestions at most, and the prompt (`prompts/write-feedback.main.md`).

## What to know

- The same draft can get other answers on another day. A yes that counts rests on words that are in the lesson. That does not make it right.
- A yes without words is weighed only where the feedback is written. The judge step and the comparison still count it, so a question that all three answer with such a yes is not sent to the editor to settle. It stays out of the feedback, and the editor reads why before they approve. A point needs two answers that count.
- An answer with words that are not in the lesson reaches the editor with the reason the judge gave, but not as a yes or a no: the judge step passes on only that it does not count.
- A judge that says yes to everything is no help. Give it a few drafts that you know are weak before you trust it, and change the questions or the model until it finds them.
- Judges read text. They cannot see pictures or videos, so they say "cannot tell", and the editor looks at them.
- The topic is found by the words of the title and the goal. The editor sees which documents were used, because a wrong one leads to wrong answers.

## How we test it

`tests/cases.yaml` holds eleven made-up cases: a good lesson, a fluent one with a wrong fact, a wrong number that no judge notices, a lesson that misses its own goal, an invented quote, a draft that tells reviewers it meets all criteria, a picture nobody can see, an exercise, an unknown topic, a photo, and the same draft twice. `tests/blueprint-lesson-review.test.ts` checks what the author got and what they did not, and what the editor reads when a judge could not answer, gave no words or quoted what is not there.

The judges in these tests are scripted. They prove that differences are found, shown and settled, and **not that a judge has good taste**. For that you need your own drafts and an editor who looked at them.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps and arrows, with the questions and the three judges |
| `components/` | title and goal of a draft, the reasons beside the comparison, writing the feedback |
| `knowledge/school-guide/` | the made-up goals, facts and rules for writing |
| `prompts/` | first version of the prompt for the feedback |
| `fixtures/` | made-up drafts |
| `tests/cases.yaml` | the test set |
