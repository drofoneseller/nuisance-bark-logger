# Check your own rules

The logger is only useful if the record it makes fits the rule you live under. Ours shaped several decisions.
This page describes our rule, what it led us to build, and how to find and read yours.

Nothing here is legal advice. We are not lawyers, and we read one county's rule for our own purposes.

## The rule we were working under

We live in unincorporated Montezuma County, Colorado: outside any town, so the county's rules apply and the
Sheriff's Office enforces them.

The rule is **Montezuma County Resolution 2012-17**, adopted on 3 December 2012. What we found when we read it:

- It makes it unlawful to keep a dog that is "not under control", and its definition of control includes that the
  dog "shall not make unreasonable noise".
- **There is no number.** No count of minutes, no hours of the day, and no definition of "unreasonable".
- The Sheriff's Office enforces it. A deputy who has probable cause can issue a citation, which goes to County
  Court.
- It is a class 2 petty offense: $50 for a first violation and $100 for a second by penalty assessment, and up to
  $1,000 or 90 days on conviction.
- It says nothing about what the person complaining has to provide.

Two cautions about our own reading. The county publishes the resolution as a scanned image, so it took some effort
to read at all, and we could not confirm whether it has been amended since 2012. And nobody official ever tested
our record against it, because the matter was settled between neighbours first.

## What that rule meant for the tool

Because the standard is "unreasonable" and not a number, a single long recording proves little. The log has to
make a pattern obvious to someone who was not there. So:

- The report leads with how many **clock hours of the day were interrupted** by barking, and how many mornings,
  afternoons and evenings were free of it, across many days.
- It shows the number of days with barking out of the days recorded, and how much of that time the logger was
  actually listening.
- Every entry has sound behind it, and a deputy has to be able to hear it. We built a small password-protected
  page of short clips for that.
- Because a deputy needs probable cause, the record has to be believable: fixed timestamps, file fingerprints that
  show nothing was altered, and a plain statement of which episodes a person listened to and which were decided
  by an automatic rule.

If your rule is different, different things matter. That is why you should read it before you set anything up.

## What to find out about your own

**Which rule applies.** Inside a city or town it is usually a municipal ordinance. Outside, a county one. A
homeowners' association or a lease may add its own. There may be both a general noise rule and an animal rule;
barking is often in the animal one.

**How the standard is written.** There are two common kinds, and they call for different evidence:

- A *number*: for example barking that continues for some count of minutes, or more than so many times within a
  period, sometimes with a shorter allowance at night. If yours is like this, what you need is each episode's
  length and the gaps inside it, measured the way the rule measures. Check how the rule treats pauses, because
  the logger joins barks less than a minute apart into one episode (`merge_gap_s` in the settings).
- A *reasonableness* standard, like ours: "unreasonable", "habitual", "disturbs the peace". Here the pattern over
  days is the case.

**Hours.** Many rules are stricter at night. The logger's night hours are a setting (`night`), and the report
splits barking into day and night.

**Who enforces it, and how a complaint is made.** Animal control, police, sheriff, code enforcement or a court.
Ask what they want to receive: a written log, recordings, a signed statement, a form.

**Who has to complain.** Some places require complaints from more than one household, or a sworn statement, or
that you appear as a witness. A recording does not replace those.

**Whether there is a step before enforcement.** A warning letter, a mediation service, a required attempt to
talk to the owner. Talking first is what settled ours.

**Exemptions.** Working farm dogs, kennels, dogs provoked by a trespasser, and similar.

**Recording law.** A separate question from the noise rule. Recording sound on your own property is generally
treated differently from recording other people's conversations, and the rules for conversations vary a great deal
between states and countries. Point the microphone at your own yard, do not publish anything with voices in it,
and check what applies to you.

## A prompt for finding and reading your rule

Give this to an AI assistant that can search the web. Fill in the first line.

```text
I live at [city or town, county, state or province, country]. [I am inside the city limits / outside
any city / not sure.] A neighbour's dogs bark a great deal and I am setting up an automatic log of
it. Help me find the rule that actually applies at my address and understand what evidence fits it.

Please find and tell me, with a link to the official source for each point:
1. Which rules apply: city or county noise ordinance, animal control ordinance, state law, and
   whether a homeowners' association or lease could add to them. Say which one governs barking.
2. The exact wording of the standard for barking. Quote it. Is it a number (minutes, repetitions,
   decibels) or a judgement such as "unreasonable" or "habitual"? If a number, how does it treat
   pauses in the barking?
3. Whether different hours of the day are treated differently.
4. Who enforces it and how a complaint is made. Is there a form? Is there a warning or mediation
   step first?
5. What the complainant must provide: a written log, recordings, a sworn statement, complaints
   from more than one household, appearing in court.
6. The penalty, and any exemptions.
7. Whether the rule has been amended, and when the version you found is dated.
8. Separately: what the law here says about making audio recordings on my own property that may
   pick up sound from next door, and anything I should avoid.

Be explicit about what you could not find or could not read, and do not guess at wording. If a
document is a scan you cannot read, say so and tell me whom to ask for the text. Finish with a
short list of what my log should measure and show, given this rule, and what I should ask the
enforcing office before I rely on it. Remind me that this is not legal advice.
```

Then read the rule yourself, and if it matters, telephone the office that enforces it and ask what they would
want to see. A five-minute call can save weeks of collecting the wrong thing.

## Turning what you learn into settings

| What your rule says | What to look at in the logger |
|---|---|
| A count of continuous minutes | Each episode's length in the report; `merge_gap_s` for how pauses are joined |
| Stricter at night | `night` start and end hours |
| A pattern, "unreasonable" or "habitual" | The hours-interrupted and bark-free-period figures, over as many days as you can |
| Recordings must be provided | `rbl report` with its manifest; `rbl share` for clips someone else can play |
| The record must be shown to be unaltered | `rbl verify` re-checks every file against the manifest |

An AI assistant that has this repository open can make these changes with you; see the prompt in the README.
