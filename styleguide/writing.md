# Writing guide

How PiTerm's interface talks. It reads like a person who knows the machine, explaining plainly: short sentences,
everyday words, no hype. Examples are the app's own strings.

## Principles

1. **Say what happens, in the user's words.** "Approving picks the task up again." not "Task resumption will be
   initiated upon approval."
2. **Short sentences, one idea each.** "Paste the access token from `~/.config/pi-term/token` on your Mac. It's saved
   only in this browser."
3. **Plain words.** Use "folder", "machine", "agent", "chat". Leave out "utilize", "leverage", "seamless", "robust"
   and "please".
4. **No exclamation marks and no apologies.** A failure says what happened and what to do. Write "That token was
   refused. Check it and try again.", not "Oops! Something went wrong."

## Buttons and menu rows

- **A verb for what happens:** Approve, Deny, Connect, Delete, Pause, Run now, Create agent. Don't use OK or Submit.
- **Sentence case, no trailing full stop:** "Create agent", not "Create Agent".
- **Name the thing when the verb alone is unclear:** "Open in chat", "Schedule a job".
- **Make the destructive action say exactly what it does.** A confirmation's button repeats the verb of its title:
  "Delete chat?" → Delete.

## Headings and labels

- Sentence case everywhere: "Needs attention", "Setup at a glance".
- A section's name is a noun ("Connectors", "Devices"). An empty state's title says what isn't there yet ("Nothing
  coming up").
- A label names the item. A hint under it says what the item does or who sees it ("Approvals, reminders, finished
  tasks").
- Uppercase only for a rail's group labels (`.overline`), which is CSS, not the text. The words stay sentence case
  in the markup.

## States, empty pages and errors

- **A state is a word beside its dot:** "Working", "Your turn", "Failed", "Paused", "Stopped". Never a dot alone.
- **An empty page says what will show there and how to start it:** "Reminders Main sets for you, and jobs it runs on
  a schedule, show here, soonest first." Then one button.
- **An error says what failed, and the next step if there is one:** "Could not list folders: no machine is
  connected (the Mac is asleep and the cloud machine isn't running)." Then "Check again".
- **Say what is lost before it's lost:** "This deletes "Trip helper". Deleted chats are hidden now and removed from
  storage later."

## Numbers, times and names

- Figures, not words: "2 files changed", "1 of 2", "every 2h".
- Times are the clock's: "11:00 AM", "21 Oct 01:51". Relative times are short: "2m", "28m", "1h", "15d ago".
- Join facts with a middle dot and spaces: "Primary · Personal · never connected".
- Paths, commands, ids, branches and model names are written exactly and set in mono, for example
  `fix/checkout-tax` or `job_ci`.
- Call the agent by its name ("Main", "Reddit scout"), not "the AI" or "the assistant".

## Checklist

- [ ] Could the sentence be shorter without losing anything?
- [ ] Does the button say what happens?
- [ ] Does an error say what to do next?
- [ ] Is every state in words, not only colour?
- [ ] Sentence case, no exclamation marks, no "please"?
