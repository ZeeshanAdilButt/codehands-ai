# Incoming referral letters

**For:** medical practices and clinics that get referral letters from other practices.

Tallow Bridge Clinic is a made-up clinic. All practices, people and letters in this sample are invented.

## The problem

Referral letters arrive as scans, faxes and PDFs. Some lack a date of birth, a question or a page. Staff find out late, and the patient waits.

## What it is, and what it is not

This is office work only. It does not diagnose, it gives no medical advice, and no AI decides or suggests how urgent a patient is. A person reads every letter and decides the queue and the priority.

It is an example to start from. It does not claim to meet any law or standard for health data. Check what applies to you before real letters go in, above all where the files are kept, who may open them, and which AI provider reads them.

## What this does

1. A letter arrives as a file. Each letter is its own run, so one that waits never holds up another.
2. The text is taken out. A PDF with text is read exactly. Only a scanned page goes to an AI, which copies it.
3. An AI takes out who it is about, who sent it, what is asked, and the letter's own words about how soon. Each value comes with the words it was read from. A value whose words are not in the letter is not taken, and neither is a date that is another day than its words say.
4. Code compares this with the letter: two patients in one file, two dates of birth, "page 1 of 3" when one page came. For two things it also looks in the text itself, so a reader that left one out does not hide it: a date right after "born", "DOB" or "date of birth", and a second line "Re:" or "Patient:" with another name.
5. When something is missing, a fixed question is filled in. It names the letter by its reference, and not the patient. The address comes from your own list of practices.
6. The secretary looks at the letter and the question. Only after a yes is it sent, and the run waits up to three days for the answer.
7. A person gets the letter on one page, with its own sentences about how soon and the answer. They fill in the queue and the priority.
8. The decided letter goes on your referral list.

## Where a person is asked

- **Before a question goes out.** The secretary has four hours. After a no, or without an answer, the letter goes straight to step 7. So no letter waits for a reply that a person has not been asked to look at first.
- **For the address**, when the practice is not in your list. An address in the letter is shown and never used by itself.
- **For every letter**, to set the queue and the priority. Both fields start empty, and the letter comes back while one of them is. A no ends the run without an entry on the list: use it when you deal with the letter in another way.
- **For other mail.** An answer from somebody else than the practice that was asked does not count as the answer. It gets a run of its own, `referral-mail`, which names the letter it belongs to. An out of office note is kept with the letter, and the waiting goes on.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `referral-list` | the list the decided letters go on | write |
| `referral-mail` | the mailbox that sends the question and gets the answer | write |

Your list of referring practices is a data table, `referring_practices`, with a name and an email address for each, up to 1,000. In the sample the systems are stand-ins on your own computer, so nothing leaves it.

## What you can tune

- The question itself: it is a fixed text on the step `question`, and no AI writes to anybody.
- The times: four hours on `may_ask`, three days on `reply`. When you change the three days, change the sentence in the setting `waited` on `entry` too.
- Which details a letter must have: the `fields` on the step `read`.
- The prompt in `prompts/`, in the Prompts screen.

## Good to know

- A reader can miss things, above all a note by hand on a scan. The page says when a scan was read by AI. Look at the original too.
- What code finds in the text by itself is little: a date right after "born", "DOB" or "date of birth", and another name in a line that starts with "Re:" or "Patient:". The name has to look like one: a first name and a family name in either order ("Owen Strake", "Strake, Owen"), or a title and a family name ("Mrs Strake"), with capital letters. Two greetings or two "page 1" in one file give a hint and change nothing else. A second patient or a second date of birth that is written in another way is only noticed when the reader names both.
- A date of birth that code found and the reader did not give is put on the page, with a note that says so. "03/05/1961" can be two days. It is named as such and not put in the field. Beside another date none is chosen, and alone the practice is asked to write the month as a word.
- It looks for the patient's name and date of birth in the question before it is sent, as far as they were read from the letter or found by code. The family name counts in capitals and in small letters too, and so do the first name with an initial and a year with two digits. A first name alone is not looked for. Other details are for the secretary to see.
- A family name can also be an ordinary word, such as Page. In small letters it is let through only where the fixed question has that word itself ("page 2 and 3 of 3"). Anywhere else the question comes back, and the reason names the word.
- The answer of a practice will often hold details of the patient. Use a mailbox that is meant for that.
- Files that come with an answer are named and not read. Hand them in as letters of their own.
- The sentences about how soon are picked by a list of words (urgent, routine, today, this week, cannot wait, two-week wait and more). When none is found the page says so and asks you to look in the letter. It never says that the letter has none.
- A missing page is noticed when the page is marked as "page 1 of 3", "page 1/3", "Pages: 1 of 3", "P. 01/03", "Sheet 1 of 3", or "1 of 3" alone on a line.
- It does not notice when the same letter comes twice.
- Four hours and three days are clock time. Nights and weekends count.

## How we test it

`tests/cases.yaml` holds eleven letters: a complete one, "not urgent at present", a missing date of birth, two patients in one file, two dates of birth, a missing page, a scan with a note by hand, a practice nobody knows, and a fax too faint to read. `tests/blueprint-referral-letters.test.ts` checks what is sent and filed, the waiting, the mail from other people, and what code finds in the text when a reader names only one of two patients or dates of birth.

They run with a stand-in model that plays a reader. This shows that the steps, the checks and the questions to people work. It does not show how well a real model reads your letters. Try that with letters you are allowed to use before you rely on it.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps and arrows |
| `workflows/referral-mail.yaml` | the small workflow for mail that answers no open question |
| `components/` | comparing the letter, addressing the question, the last look before it is sent, the page for the person |
| `prompts/` | reading a letter |
| `fixtures/` | the made-up letters |
| `tests/cases.yaml` | the test set |
