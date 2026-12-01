import { describe, expect, it } from "vitest";
import { classifyFallback, stripQuoted } from "@/engine/classify";
import type { DietaryCounts, Intent } from "@/engine/types";

type Case = [text: string, intent: Intent, plus?: number | null, dietary?: DietaryCounts | null];

const CASES: Case[] = [
  // Attending
  ["Yes, count me in!", "ATTENDING", null, null],
  ["will bring my wife", "UNCLEAR"], // no attendance phrase on its own
  ["I'll be there, will bring my wife", "ATTENDING", 1, null],
  ["sure — 2 of us, both veg", "ATTENDING", 1, { VEGETARIAN: 2 }],
  ["sure, +1, both veg", "ATTENDING", 1, { VEGETARIAN: 2 }],
  ["no nuts but count me in", "ATTENDING", null, { NUT_ALLERGY: 1 }],
  ["Confirming. I'm vegan.", "ATTENDING", null, { VEGAN: 1 }],
  ["Yes! Coming with my husband and 2 kids. I'm gluten free.", "ATTENDING", 3, { GLUTEN_FREE: 1 }],
  ["We'll be 3. One vegetarian, one jain.", "ATTENDING", 2, { VEGETARIAN: 1, JAIN: 1 }],
  ["Count us in - table for 4, all of us vegetarian", "ATTENDING", 3, { VEGETARIAN: 4 }],
  ["I'll be there, just me. No dietary restrictions.", "ATTENDING", 0, {}],
  ["Would love to come! Non-veg is fine.", "ATTENDING", null, {}],
  ["See you there, lactose intolerant though", "ATTENDING", null, { DAIRY_FREE: 1 }],
  ["Yes, I'll come alone", "ATTENDING", 0, null],
  ["I'm in!", "ATTENDING", null, null],
  ["haan aa raha hoon", "ATTENDING", null, null],
  ["haan, biwi ke saath aaunga", "ATTENDING", 1, null],
  ["Definitely attending, plus one. She is halal.", "ATTENDING", 1, { HALAL: 1 }],
  ["Yes, I might be a bit late though", "ATTENDING", null, null],
  ["OK", "ATTENDING", null, null],
  // Declined
  ["Sorry, can't make it", "DECLINED"],
  ["I have to decline, travelling that week", "DECLINED"],
  ["Unfortunately I won't be able to attend.", "DECLINED"],
  ["No", "DECLINED"],
  ["No thanks.", "DECLINED"],
  ["Regret I cannot attend", "DECLINED"],
  ["nahi aa paunga, sorry", "DECLINED"],
  ["Maybe not coming, sorry", "DECLINED"], // decline outranks hedge
  // Opt-out
  ["please stop emailing me", "OPT_OUT"],
  ["STOP", "OPT_OUT"],
  ["Unsubscribe", "OPT_OUT"],
  ["Remove me from this list. Leave me alone.", "OPT_OUT"],
  ["Yes I'm coming but stop emailing me", "OPT_OUT"], // precedence
  // Unclear
  ["maybe, let me check", "UNCLEAR"],
  ["Yes, but let me check my calendar", "UNCLEAR"], // hedge beats bare yes
  ["Not sure yet, will get back to you", "UNCLEAR"],
  ["Tentatively yes", "UNCLEAR"],
  ["I'll try to make it", "UNCLEAR"],
  ["Is there parking at the venue?", "UNCLEAR"],
  ["", "UNCLEAR"],
  ["shayad aa jaunga", "UNCLEAR"],
  ["I am in Mumbai that week", "UNCLEAR"],
];

describe("classifyFallback — real-world replies", () => {
  for (const [text, intent, plus, dietary] of CASES) {
    it(`${JSON.stringify(text)} → ${intent}`, () => {
      const c = classifyFallback(text);
      expect(c.intent, c.reason).toBe(intent);
      expect(c.source).toBe("fallback");
      if (plus !== undefined) expect(c.plus_ones).toBe(plus);
      if (dietary !== undefined) expect(c.dietary).toEqual(dietary);
    });
  }

  it("a reply that is only a quoted signature is UNCLEAR", () => {
    const text = "--\nRohan Kapoor\nDirector, Kapoor & Co\n+91 98200 00000";
    expect(classifyFallback(text).intent).toBe("UNCLEAR");
  });

  it("ignores the quoted original under the reply", () => {
    const text = "Sorry, can't make it.\n\nOn Mon, 30 Nov 2026 at 12:00, Basil & Brass <rsvp@gmail.com> wrote:\n> Are you coming? Reply yes, count me in!";
    expect(classifyFallback(text).intent).toBe("DECLINED");
  });

  it("strips Gmail's attribution line when Gmail wraps it over two lines (seen live, 1 Dec)", () => {
    const text = "Yes, I'll be there, +1, both veg\n\nThank you!\n\nOn Tue, 1 Dec 2026, 2:48 pm Basil & Brass Events, <\nvarun@pg27.mesaschool.co> wrote:\n> You're invited to Gate 1 Spike Dinner. Are you coming?";
    expect(stripQuoted(text)).toBe("Yes, I'll be there, +1, both veg\n\nThank you!");
    expect(classifyFallback(text)).toMatchObject({ intent: "ATTENDING", plus_ones: 1, dietary: { VEGETARIAN: 2 } });
  });

  it("does not treat a sentence that merely starts with 'On' as a quote", () => {
    expect(stripQuoted("On second thoughts, count me in!\nSee you there")).toBe("On second thoughts, count me in!\nSee you there");
  });

  it("strips Outlook-style headers and mobile signatures", () => {
    expect(stripQuoted("Count me in\nSent from my iPhone\n\nFrom: Basil\nSubject: RSVP")).toBe("Count me in");
  });

  it("clamps plus-ones to 0–20", () => {
    expect(classifyFallback("Yes! Bringing 50 friends").plus_ones).toBe(20);
  });

  it("does not count a plus-one's diet beyond the party size", () => {
    const c = classifyFallback("Yes, all of us vegan");
    expect(c.dietary).toEqual({ VEGAN: 1 });
  });

  it("is deterministic", () => {
    for (const [text] of CASES) expect(classifyFallback(text)).toEqual(classifyFallback(text));
  });
});
