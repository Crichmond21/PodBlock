import { extractAdIntervals } from "../utils/adExtractor";
import { NormalizedTranscription, TranscriptionSegment } from "../utils/audioChunker";
import { AdInterval } from "../types/episode";

/**
 * Live end-to-end tests of LLM ad extraction (AWS Bedrock) across 9 compact,
 * representative podcast archetypes grounded in real Whisper transcripts:
 *
 *  1. Automotive Talk / Megaphone (THIS CAR POD! EP143):
 *     pre-roll DAI, opening-hook host read + back-to-back sponsor, non-URL podcast
 *     cross-promo ("Drive with Jim Farley"), host joke trap, post-roll DAI + EOF tail.
 *  2. True Crime Narrative (Casefile):
 *     multi-sponsor mid-roll pod (break bumper + Monday.com + Ethos + Claude) without
 *     stopping early after the first/second ad.
 *  3. Pop Culture / Comedy (Good Noticings):
 *     pre-roll DAI + mid-roll back-to-back podcast cross-promos with rhetorical-question
 *     opening hook and "wherever you get your podcasts" CTA + non-ad AI discussion trap.
 *  4. Independent True Crime (10 to Life):
 *     pre-roll DAI + host Patreon spot with trailing "/handle" CTA segment + editorial
 *     listener-tip email outreach false-positive trap.
 *  5. Reality TV / Entertainment Recap (RHAP):
 *     stacked pre-roll DAI (Whisper-garbled brand) + stacked mid-roll DAI (Meta + Kia
 *     dealer CTA) followed immediately by host read (Quince) without bleeding into show.
 *  6. Ad-Free Policy / Economics Talk (Words & Numbers):
 *     strict zero-ad control with brand/tech/AI mentions and host sign-off.
 *
 * Run via: npm run test:e2e:ads
 * Excluded from `npm test` to keep unit CI deterministic and free of AWS costs.
 */

interface ExpectedAdBlock {
    label: string;
    startSeconds: number;
    endSeconds: number;
    /** Max allowed error (in seconds) on start and end boundaries. */
    maxStartErrorSeconds?: number;
    maxEndErrorSeconds?: number;
    /** Substrings expected to appear in combined sponsor labels covering this block. */
    expectedSponsors?: string[];
}

interface ProtectedNonAdSpan {
    label: string;
    startSeconds: number;
    endSeconds: number;
}

interface AdExtractionScenario {
    name: string;
    podcastTitle: string;
    episodeTitle: string;
    episodeDescription?: string;
    transcription: NormalizedTranscription;
    expectedAds: ExpectedAdBlock[];
    protectedSpans: ProtectedNonAdSpan[];
}

function buildTranscription(
    lines: Array<[number, number, string]>,
    durationSeconds?: number
): NormalizedTranscription {
    const segments: TranscriptionSegment[] = lines.map(([start, end, text], idx) => ({
        id: idx,
        start,
        end,
        text,
    }));
    const lastEnd = segments[segments.length - 1]?.end ?? 0;
    return {
        text: segments.map((s) => s.text).join(" "),
        durationSeconds: durationSeconds ?? lastEnd,
        segments,
    };
}

function overlapSeconds(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
    return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

function findCoveringIntervals(intervals: AdInterval[], block: ExpectedAdBlock): AdInterval[] {
    return intervals.filter(
        (i) => overlapSeconds(i.startSeconds, i.endSeconds, block.startSeconds, block.endSeconds) > 0
    );
}

const SCENARIOS: AdExtractionScenario[] = [
    {
        name: "1. Automotive Talk / Megaphone (pre-roll DAI, back-to-back host reads w/ hook, non-URL podcast promo, joke trap, post-roll DAI + EOF tail)",
        podcastTitle: "THIS CAR POD! with Doug DeMuro & Friends!",
        episodeTitle: "Doug's Dream Cars, Reviewing 90s Concept Cars, and What Is Peak Car? THIS CAR POD! EP143",
        episodeDescription:
            "Have a question you want answered on the podcast next week? Ask HERE https://crsnbds.com/PODQUESTIONS " +
            "Thank you to our sponsors! " +
            "Perplexity AI - Start your free trial of Perplexity Computer today at PPLX.ai/cars and experience the next phase of AI. #ad " +
            "TrueCar - A better deal starts with better data at: TrueCar.com/DOUG " +
            "Drive w/ Jim Farley - DRIVE with Jim Farley - Listen to the latest episodes at https://lnk.to/drivewithjimfarleyPS!thiscarpod " +
            "Chapters: 00:00 THIS CAR POD! 01:09 UnAnswered Community Questions",
        transcription: buildTranscription(
            [
                // Pre-roll DAI: Coca-Cola + Mike & Ike (0.00 - 59.80)
                [0.0, 3.0, "Finish your essay a day early?"],
                [3.0, 4.4, "That deserves a..."],
                [4.4, 8.12, "Finally folded that laundry!"],
                [8.12, 14.0, "Parallel parked on the first try?"],
                [14.0, 18.8, "No matter what you accomplish today,"],
                [18.8, 21.44, "celebrate with an ice-cold Coca-Cola!"],
                [21.44, 27.16, "Because even the little wins deserve a big ahh! Enjoy Coca-Cola!"],
                [30.0, 36.88, "Music makes everything better. Just like fruity, chewy, Mike and Ike original fruits."],
                [36.88, 46.4, "Whether you're vibing with friends or looking for a little solo self-care, we got you with five fruity flavors to help you reset, relax, and recharge."],
                [46.4, 57.4, "Grab a box of Mike and Ike original fruits and savor the flavor of your favorite chewy candy."],
                [57.4, 59.8, "Mike and Ike, we got you!"],
                // Show intro & Peak Car Q&A (60.00 - 102.00)
                [60.0, 68.34, "Hey! Hello and welcome to a special holiday episode of this car pod. I'm Nick and I'm Kenan."],
                [68.34, 77.6, "Today we're answering community questions. Next question from Domelight: have we reached peak car?"],
                [77.6, 88.2, "Peak car was 2005 to 2010 when you had manual transmissions, V10s, V12s, and non-hybrids."],
                [88.2, 97.4, "For enthusiasts, that peak car era is 20 years out, bottom of depreciation curves, right where we want to be."],
                [97.4, 100.2, "Yeah, that's true. I agree. Yep. So it depends."],
                [100.2, 102.1, "As with everything, it depends. Depends on what you determine as the peak."],
                // Host Read #1 + #2 back-to-back: Perplexity Computer (102.1 - 152.0) + TrueCar (152.0 - 221.0)
                [102.1, 105.3, "Every AI expert I follow swears by a different tool."],
                [105.3, 108.4, "So every project starts with do I use this one or that one?"],
                [108.4, 116.5, "Last month I went down a Rolls-Royce Phantom rabbit hole pulling market prices comparing model years figuring out what one actually costs to keep on the road."],
                [116.5, 124.1, "One AI was better at research, another writing, and none of them finished a job. I spent more time picking tools than getting anywhere."],
                [124.1, 130.7, "That's why I'm hooked on Perplexity Computer. Instead of being locked into one model, you get them all and it picks the right one for every step."],
                [130.7, 134.4, "I just tell it what I need and it keeps going until the project's done. For a limited time only,"],
                [134.4, 141.4, "our listeners can try Perplexity Computer for free. Head to PPLX.AI slash cars."],
                [141.4, 148.6, "That's PPLX.AI slash cars to try computer today. Most AI tools are still answering questions"],
                [148.6, 152.0, "while Perplexity Computer is completing full projects."],
                [152.0, 156.9, "This episode of this car pod is brought to you by TrueCar, which is good timing because"],
                [156.9, 162.5, "I'm about to go shopping for a Jeep Wrangler 392 to replace my convertible G-Wagon."],
                [162.5, 172.9, "And before I buy it, I'll absolutely be using the curve on TrueCar. It's a real bell curve of what people actually paid for the exact same car near you."],
                [172.9, 183.7, "Sticker price is marked, the peak is what most people paid, and TrueCar certified dealers give you private offers below what others paid."],
                [183.7, 197.5, "TrueCar stacks your manufacturer, dealer, and TrueCar member incentives in one place. Eligible shoppers can save 10% or more on their next car."],
                [197.5, 210.0, "Lock it in with a savings certificate in your Apple or Google wallet, show it, drive away. So that's TrueCar. The truth about what cars are worth."],
                [210.0, 219.2, "Save time, save money, check TrueCar before you buy."],
                [219.2, 221.0, "Link is in the show notes."],
                // Episode Q&A (221.0 - 252.0)
                [221.0, 229.0, "Here's a good question for Nick, who's very excited about getting his Gallardo Superleggera back today."],
                [229.0, 239.0, "What level of weight savings should an automaker achieve to actually get props? Ten percent would be a big threshold."],
                [239.0, 249.0, "Look at that Youabian Puma photo. It is objectively the ugliest car ever made. The guy who made it lost his mind."],
                [249.0, 252.0, "People know nothing. They can't see anything there. There is no taste."],
                // Host Read #3: Drive with Jim Farley podcast promo — NO URL, NO "subscribe" (252.0 - 298.5)
                [252.0, 255.6, "God, if you've seen Ford versus Ferrari,"],
                [255.6, 260.2, "you've seen Robert Nagel's work. He designed the race action for that movie and he just"],
                [260.2, 265.4, "sat down with the guy who actually runs forward on the new season of drive with Jim Farley."],
                [265.4, 269.2, "It's a podcast where Jim talks to some of his favorite people about what they drive"],
                [269.2, 274.4, "and what drives them to succeed. Nagel gets into how they staged the chaotic Le Mans start"],
                [274.4, 279.4, "plus the driving rig he invented that earned him an Academy Award. Formula Drift Champ"],
                [279.4, 284.9, "Vaughn Gittin Jr. in this season two is on talking about the discipline of having fun."],
                [284.9, 289.7, "I checked out a few episodes and at an hour and a half each, they're perfect for a drive."],
                [289.7, 293.7, "Start with the Nagle one to listen to drive with Jim Farley search for drive with Jim"],
                [293.7, 295.7, "Farley and your podcast app."],
                [295.7, 298.5, "That's drive with Jim Farley."],
                // Episode Q&A + false-positive Jim Farley banter + sign-off (298.5 - 348.0)
                [298.5, 308.8, "Next question: if you were approached for a role as a consultant for a car manufacturer, would you consider it?"],
                [308.8, 320.0, "I realized that door has closed for me. I have no desire of sitting in meetings trying to get cars approved."],
                [320.0, 329.0, "My pick for the record, I would head up the SVT team at Ford. Mystichrome will become a standard color across the entire Ford lineup."],
                [329.0, 336.5, "I've got ideas. Jim Farley, you're listening, I'm sure. Holler at Nick Roshan on Instagram."],
                [336.5, 344.5, "We got anything else? What do you wish for from Santa this year? A long hug from Nick. Thanks everyone, see you next week!"],
                [344.5, 354.5, "♪♪"],
                // Post-roll DAI: Coca-Cola (354.5 - 380.6) + 3.0s trailing silence to 383.6
                [354.5, 357.5, "Finish your essay a day early."],
                [357.5, 360.5, "That deserves a..."],
                [360.5, 363.5, "Finally folded that laundry."],
                [363.5, 366.5, "Parallel parked on the first try."],
                [366.5, 375.0, "No matter what you accomplished today, celebrate with an ice cold Coca-Cola, because even the little wins deserve a big ahh!"],
                [375.0, 380.6, "Enjoy Coca-Cola!"],
            ],
            383.6
        ),
        expectedAds: [
            {
                label: "Pre-roll DAI (Coca-Cola + Mike & Ike)",
                startSeconds: 0.0,
                endSeconds: 59.8,
                maxStartErrorSeconds: 2,
                maxEndErrorSeconds: 4,
            },
            {
                label: "Mid-roll Host Read #1+#2 (Perplexity Computer + TrueCar)",
                startSeconds: 102.1,
                endSeconds: 221.0,
                maxStartErrorSeconds: 8, // 2-sentence generic AI teaser runs 102.1..108.4 before personal story
                maxEndErrorSeconds: 4,
                expectedSponsors: ["perplexity", "truecar"],
            },
            {
                label: "Mid-roll Host Read #3 (Drive with Jim Farley)",
                startSeconds: 252.0,
                endSeconds: 298.5,
                maxStartErrorSeconds: 6,
                maxEndErrorSeconds: 4,
                expectedSponsors: ["jim farley"],
            },
            {
                label: "Post-roll DAI (Coca-Cola snapped to EOF)",
                startSeconds: 354.5,
                endSeconds: 383.6,
                maxStartErrorSeconds: 11, // outro music bumper runs 344.5..354.5
                maxEndErrorSeconds: 2,
            },
        ],
        protectedSpans: [
            { label: "Show intro & Peak Car Q&A", startSeconds: 62.0, endSeconds: 100.0 },
            { label: "Lightweight & Puma Q&A", startSeconds: 222.0, endSeconds: 251.0 },
            { label: "OEM consultant Q&A & Jim Farley joke", startSeconds: 300.0, endSeconds: 344.0 },
        ],
    },

    {
        name: "2. True Crime Narrative (Casefile: 3-sponsor stacked mid-roll pod — Monday.com + Ethos + Claude)",
        podcastTitle: "Casefile True Crime",
        episodeTitle: "Case 361: Investigation",
        episodeDescription:
            "A small French town investigation uncovers decades of secrets. Hosted on Acast. See acast.com/privacy for more information.",
        transcription: buildTranscription([
            // Case narration (0 - 34)
            [0.0, 9.0, "On a quiet afternoon in September 2020, shoppers in Carpentras walked through the local supermarket aisles."],
            [9.0, 18.0, "A female security agent employed by the supermarket was monitoring the CCTV system when she noticed something unusual."],
            [18.0, 27.0, "Police arrived within ten minutes, seized the man's mobile phone, and opened a formal inquiry at the local station."],
            [27.0, 34.0, "What investigators uncovered on the device would shock the entire community."],
            // Stacked 3-sponsor mid-roll break: Bumper + Monday.com + Ethos + Claude (34 - 175)
            [34.0, 44.0, "Case file will be back shortly."],
            [44.0, 48.0, "Thank you for supporting us by listening to this episode's sponsors."],
            [48.0, 55.0, "I need a small app. IT says three months."],
            [55.0, 62.0, "With Monday.com, just describe the app you need and it's built on your team's data in minutes. No IT ticket."],
            [62.0, 66.0, "Go to Monday.com, the AI work platform."],
            [66.0, 75.5, "In today's world, planning ahead isn't always top of mind, but not having life insurance can leave families facing difficult financial uncertainty."],
            [75.5, 86.0, "Life insurance is one way to help provide financial security and support when it's needed most. That's where Ethos comes in."],
            [86.0, 96.0, "Ethos makes getting life insurance fast and easy, and it's 100% online. You can get a quote in seconds, apply in minutes, and even get same-day coverage."],
            [96.0, 108.0, "There's no medical exam. Coverage options are flexible with up to $3 million available and some policies starting at around $30 a month."],
            [108.0, 119.5, "Help protect your family with life insurance through Ethos. Get your instant free quote at Ethos.com. That's E-T-H-O-S.com."],
            [119.5, 125.0, "Application times and rates may vary."],
            [125.0, 134.0, "Right now, people are exploring some of the biggest open questions in science, health, and the natural world with Claude."],
            [134.0, 144.0, "Claude is the AI for problem-solvers, and it works through the hard parts with you. So if there's a question you can't let go of, dig through it with Claude."],
            [144.0, 158.0, "An astrophysicist at Anthropic worked with Claude to build the first complete map of the sky in ultraviolet light. Claude helped predict what's there."],
            [158.0, 168.0, "For problems worth solving, get started with Claude at Claude.ai slash discover. That's Claude.ai slash discover."],
            [168.0, 175.0, "Check out Claude Pro to go further."],
            // Case narration resumes (176 - 216)
            [176.0, 186.0, "Back at the Avignon courthouse, forensic technicians spent three weeks cataloging thousands of timestamped files."],
            [186.0, 196.0, "Detective Laurent requested bank statements and telecom records from two national carriers to establish a timeline."],
            [196.0, 206.0, "Witnesses recalled seeing the silver sedan parked near the pharmacy every Tuesday afternoon."],
            [206.0, 216.0, "By November, prosecutors prepared a formal indictment that would draw international headlines."],
        ]),
        expectedAds: [
            {
                label: "Stacked mid-roll pod (Monday.com + Ethos + Claude)",
                startSeconds: 34.0,
                endSeconds: 175.0,
                maxStartErrorSeconds: 15, // acceptable whether bumper at 34s or sponsor thank-you at 44s starts it
                maxEndErrorSeconds: 4,
            },
        ],
        protectedSpans: [
            { label: "Opening case narration", startSeconds: 0.0, endSeconds: 33.0 },
            { label: "Resumed courthouse narration", startSeconds: 177.0, endSeconds: 216.0 },
        ],
    },

    {
        name: "3. Pop Culture / Comedy (Good Noticings: pre-roll DAI + back-to-back podcast promos w/ opening hook & non-ad AI banter)",
        podcastTitle: "Good Noticings",
        episodeTitle: "Noticing Ben Affleck's AI Movies and the Best of the Year",
        episodeDescription:
            "Everybody is shaking things up with their final statements of the year. May your days be merry and bright!",
        transcription: buildTranscription([
            // Pre-roll DAI: Google Gemini (0 - 32.4)
            [0.0, 4.5, "Support for the show comes from Google Gemini."],
            [4.5, 13.6, "Right now you're listening to this podcast, but you could also be doing a daily check for new apartment listings in your budget and organizing your inbox."],
            [13.6, 24.6, "How is it possible to do all these things at once by using tasks in Google Gemini? It does the busy work for you and the best part is it's free in the US."],
            [24.6, 32.4, "Try the new Gemini agent for free."],
            [32.4, 38.8, "♪♪"],
            // Show intro & banter (38.8 - 80.0)
            [38.8, 45.0, "You're noticing, Ashley. You're noticing, Claire. This is Good Noticings."],
            [45.0, 56.0, "Happy New Year! This is our farewell-to-the-year episode. We'll be back January 13th after taking two weeks off."],
            [56.0, 68.0, "My biggest pop culture takeaway of the year is that audiences are completely exhausted by algorithmic nostalgia reboots."],
            [68.0, 80.0, "Anyway, that's my pop culture reminder before we get into our final segment."],
            // Back-to-back external podcast cross-promos (80.0 - 171.0)
            // Ad A: Best of Luck with Kyla Scanlon (opening hook at 80.0 - 121.0, NO URL!)
            [80.0, 82.5, "Is it you or is it the economy?"],
            [82.5, 89.2, "You've sent the applications, nothing. At some point, you start to wonder what's broken. You or the job market?"],
            [89.2, 97.2, "I'm Kyla Scanlon, economic educator and host of Best of Luck, a new interview show about how to plan a career in this uncertain economy."],
            [97.2, 109.4, "Every episode starts with a question like is it you or the economy, or is a college degree worth it, and how do we take care of ourselves at work?"],
            [109.4, 117.1, "I've felt so inspired by these conversations already. I hope you check them out."],
            [117.1, 121.0, "Follow Best of Luck with Kyla Scanlon wherever you get your podcasts."],
            // Ad B: Net Worth and Chill (121.0 - 171.0)
            [121.0, 129.4, "Is it wrong to charge your own mom rent? What if she moved in for one month, stayed for six, and never paid the $400 you asked for?"],
            [129.4, 139.5, "On this episode of Net Worth and Chill, I'm back with a holiday edition of Am I the Financial A-hole and you guys did not hold back."],
            [139.5, 155.0, "I'm handing out honest verdicts and real advice on setting boundaries, saying the number out loud, and showing up for your people without going broke."],
            [155.0, 163.0, "Listen to Net Worth and Chill wherever you get your podcasts or watch the full episode at youtube.com slash your rich BFF."],
            [163.0, 171.0, "Subscribe today wherever you listen to podcasts."],
            // Episode content resumes — SNL & AI discussion (171.0 - 210.0)
            [171.0, 180.5, "So this week on Saturday Night Live, Timothee Chalamet started to take a bow, stopped halfway down, and said hold on I have something to say."],
            [180.5, 194.0, "And what he said was the people who are experts on this artificial intelligence stuff are saying we need guardrails, and honestly I have no clue what I'm talking about."],
            [194.0, 210.0, "It was weirdly funny because every movie studio is talking about AI tools right now and actors are still figuring out how to respond."],
        ]),
        expectedAds: [
            {
                label: "Pre-roll DAI (Google Gemini)",
                startSeconds: 0.0,
                endSeconds: 32.4,
                maxStartErrorSeconds: 2,
                maxEndErrorSeconds: 7, // music bumper runs 32.4..38.8
            },
            {
                label: "Mid-roll back-to-back podcast promos (Kyla Scanlon + Net Worth and Chill)",
                startSeconds: 80.0,
                endSeconds: 171.0,
                maxStartErrorSeconds: 10, // opening rhetorical question runs 80.0..89.2 before host intro
                maxEndErrorSeconds: 4,
            },
        ],
        protectedSpans: [
            { label: "Show intro & pop culture banter", startSeconds: 40.0, endSeconds: 79.0 },
            { label: "SNL & AI discussion", startSeconds: 172.0, endSeconds: 210.0 },
        ],
    },

    {
        name: "4. Independent True Crime (10 to Life: pre-roll DAI + Patreon host read w/ trailing URL line + editorial outreach trap)",
        podcastTitle: "10 to Life",
        episodeTitle: "68: A Tragic Abduction | Leah Croucher",
        episodeDescription: "Examining the mysterious disappearance of Leah Croucher in Milton Keynes.",
        transcription: buildTranscription([
            // Pre-roll DAI: Meta (0 - 29.5)
            [0.0, 5.6, "I've grown up here my whole life and I've seen a lot of people move away looking for work, including my son."],
            [5.6, 14.9, "That's Tim, owner of a Richland Parish food truck. Across Louisiana, Meta's investment has ignited $1.6 billion of growth for businesses like Tim's."],
            [14.9, 24.9, "We started this business simply because Meta was coming. I've seen people coming back home and that's been really encouraging."],
            [24.9, 29.5, "The future is for everyone. Learn more at meta.com slash building Louisiana."],
            // Case intro (30.0 - 62.0)
            [30.0, 42.0, "To miss someone and not know why they're not there is inexplicable. Have you seen Leah because she's not been at work today?"],
            [42.0, 55.0, "I'm Annie Elise and today we are reopening the case of Leah Croucher. Let's jump right in."],
            // Host-read Patreon spot (55.0 - 115.0)
            [55.0, 67.0, "The holidays are in full swing and I am making December extra special for you inside the True Crime Club."],
            [67.0, 79.0, "Starting December 1st, we will be unlocking a new surprise every single day for 25 days of gifts, giveaway opportunities, and fun surprises for our members."],
            [79.0, 91.0, "So make sure you're an active member at the True Crime Club tier or higher so you don't miss out on holiday fun, free things, and giveaways."],
            [91.0, 106.0, "As members, you also have access to all of our episodes completely ad-free, merch discounts, giveaways, and so much more."],
            [106.0, 111.0, "Thank you for all of your support. Go check it out at patreon.com."],
            [111.0, 115.0, "Slash Annie Elise, 25 days of giveaways."],
            // Case narration + editorial tip email outreach trap (115.0 - 175.0)
            [115.0, 129.0, "Leah Croucher was born on August 14th, 1999 to her parents John and Claire Croucher in Milton Keynes."],
            [129.0, 143.0, "She was described by friends as quiet, reliable, and deeply dedicated to her family and her martial arts training."],
            [143.0, 160.0, "If you have a case suggestion or want to share a local story we should cover, send us an email at tips at tentolifepod.com and our research team will read it."],
            [160.0, 175.0, "On the morning of February 15th, 2019, Leah left her family home at 8:15 AM to walk two miles to work."],
        ]),
        expectedAds: [
            {
                label: "Pre-roll DAI (Meta)",
                startSeconds: 0.0,
                endSeconds: 29.5,
                maxStartErrorSeconds: 2,
                maxEndErrorSeconds: 4,
            },
            {
                label: "Host-read Patreon promo (including trailing /AnnieElise line)",
                startSeconds: 55.0,
                endSeconds: 115.0,
                maxStartErrorSeconds: 5,
                maxEndErrorSeconds: 2,
            },
        ],
        protectedSpans: [
            { label: "Case intro", startSeconds: 30.5, endSeconds: 54.0 },
            { label: "Case narration + editorial email outreach", startSeconds: 116.0, endSeconds: 175.0 },
        ],
    },

    {
        name: "5. Reality TV Recap (RHAP: stacked pre-roll DAI + stacked mid-roll Meta/Kia/Quince without bleeding into trivia)",
        podcastTitle: "Rob Has a Podcast | Survivor, Traitors & Reality TV - RHAP",
        episodeTitle: "Survivors Play The Weakest Link",
        episodeDescription:
            "Rob Cesternino hosts a special edition of The Weakest Link with Survivor contestants.",
        transcription: buildTranscription([
            // Pre-roll stacked DAI: Meta + ChatGPT (0 - 60)
            [0.0, 8.0, "A message to our peers, TikTok and YouTube. Join Meta's new industry standards to empower parents and support teens."],
            [8.0, 22.0, "Including a two-hour daily limit, app access off at night by default, and new parental supervision controls."],
            [22.0, 29.0, "We urge you to adopt Meta's new industry youth standards. Learn more at meta.com slash teen safety."],
            [30.0, 38.0, "I'm Dylan and today, Chatch EPT got me excited to wait in line. I wanted to step up my gift giving this year."],
            [38.0, 50.0, "It asked me who I'm getting gifts for and my budget, and it even pointed me to a local artist who sells stained glass."],
            [50.0, 60.0, "Find something that means everything with Chatch EPT. Try it today at ChatGPT.com."],
            // Trivia show banter (60 - 94)
            [60.0, 72.0, "Welcome back to Rob Has a Podcast! Tonight our Survivor alumni are playing The Weakest Link for bragging rights."],
            [72.0, 84.0, "Round one is in the books. Did anybody actually play Nintendo DS growing up?"],
            [84.0, 94.0, "I have a vague recollection of seeing kids huddled around two screens, though I was more of a Game Boy Color guy."],
            // Mid-roll stacked DAI (Meta + Kia dealer CTA) + Host read (Quince) (94 - 220)
            [94.0, 102.0, "I've grown up here my whole life and I've seen a lot of people move away looking for work, including my son."],
            [102.0, 114.0, "This is Tim, owner of a Richland Parish food truck. Across Louisiana, Meta's investment has ignited $1.6 billion of growth."],
            [114.0, 123.0, "The future is for everyone. Learn more at meta.com slash building Louisiana."],
            [123.0, 134.0, "Whoever said fork in the road must have been hungry for the Kia Sorento and Sorento Turbo Hybrid with three-row seating and a 10-year 100,000 mile warranty."],
            [134.0, 146.0, "With a capable Sorento and Sorento Turbo Hybrid, every way forward is the right way. Visit your local Kia dealer today. Kia, movement that inspires."],
            [146.0, 152.0, "Call 800-333-4KIA for details. Drive safely. See retailer for warranty details."],
            [152.0, 161.0, "Winter is coming. Remember Game of Thrones? Well, I hope your year is having a better ending than Game of Thrones."],
            [161.0, 173.0, "I'm here to talk about why I love Quince high quality staples that hold up when it counts. Their 100% Mongolian cashmere sweaters start at just $60."],
            [173.0, 190.0, "Everything is priced 50 to 80% less than similar brands because they work directly with top factories and cut out the middlemen."],
            [190.0, 206.0, "Download the Quince app for app exclusive offers or go to quince.com. Get free shipping on your order and 365 day returns."],
            [206.0, 220.0, "And when Quince asks where you heard about them, let them know it's Rob Has a Podcast, one of the best ways to support the show."],
            // Trivia show resumes (220 - 262)
            [220.0, 231.0, "Despite what everybody likes to say about me, I can take accountability, so I voted for myself in that round."],
            [231.0, 244.0, "Okay, what about Gangnam Style? You're too young for that. Owen, I did vote for you too, and the confidence with which you said China was unforgettable."],
            [244.0, 262.0, "One thing I learned from Survivor is if somebody tells you to vote for them, you vote for them!"],
        ]),
        expectedAds: [
            {
                label: "Pre-roll stacked DAI (Meta + ChatGPT)",
                startSeconds: 0.0,
                endSeconds: 60.0,
                maxStartErrorSeconds: 2,
                maxEndErrorSeconds: 4,
            },
            {
                label: "Mid-roll stacked pod (Meta + Kia + Quince)",
                startSeconds: 94.0,
                endSeconds: 220.0,
                maxStartErrorSeconds: 5,
                maxEndErrorSeconds: 4,
            },
        ],
        protectedSpans: [
            { label: "Trivia banter before mid-roll", startSeconds: 61.0, endSeconds: 93.0 },
            { label: "Trivia banter after mid-roll", startSeconds: 221.0, endSeconds: 262.0 },
        ],
    },

    {
        name: "6. Ad-Free Policy / Economics Talk (Words & Numbers: strict ZERO false-positive control)",
        podcastTitle: "Words & Numbers",
        episodeTitle: "Episode 537: Unionize This",
        episodeDescription:
            "Ant and James sit down to discuss AI identity theft, Amazon, unions, and workplace stress. 00:00 Introduction 00:15 Using AI to Fight Identity Theft",
        transcription: buildTranscription([
            [0.0, 6.2, "Next on Words and Numbers, union hijinks with a union boss. Hi, I'm James, and I'm Antony."],
            [6.2, 15.0, "And this is Words and Numbers. It's been an exciting week in economics and tech news."],
            [15.0, 32.0, "A researcher has created 600 million fake identities using AI and flooded the black market with them, destroying the value of stolen personal data."],
            [32.0, 50.0, "To the bad guys, it's like that asteroid made out of diamonds — flooding the market completely crashes the price of stolen records."],
            [50.0, 70.0, "Meanwhile, New York City is trying to tell Amazon how to run its warehouse delivery logistics, and Amazon already operates on razor-thin retail margins."],
            [70.0, 90.0, "When politicians impose uniform mandates on companies like Apple, Google, or local small businesses, consumers usually end up paying higher prices."],
            [90.0, 112.0, "I've been reading a great economics book on labor markets and unionization trends since the 1950s, and the numbers really surprise people."],
            [112.0, 132.0, "We might want to have a psychiatrist on the show someday to talk about workplace stress and how people handle job uncertainty."],
            [132.0, 152.0, "In the meantime, everybody's carrying a cross you can't see. Give them a moment of grace and be kind to each other. It's the right thing to do."],
            [152.0, 162.0, "Thanks for listening to Words and Numbers. See you next week, Ant. See you next week, James."],
        ]),
        expectedAds: [],
        protectedSpans: [
            { label: "Entire ad-free episode", startSeconds: 0.0, endSeconds: 162.0 },
        ],
    },

    {
        name: "7. Real Flagged Regression (THIS CAR POD! EP143 v2: zero DAI + back-to-back Perplexity AI & TrueCar + Drive with Jim Farley exact boundaries)",
        podcastTitle: "THIS CAR POD! with Doug DeMuro & Friends!",
        episodeTitle: "Doug's Dream Cars, Reviewing 90s Concept Cars, and What Is Peak Car? THIS CAR POD! EP143",
        episodeDescription:
            "Have a question you want answered on the podcast next week? Ask HERE https://crsnbds.com/PODQUESTIONS " +
            "Welcome to THIS CAR POD! Doug DeMuro & Friends offers weekly expert insight and opinion on breaking automotive stories, the car market, and audience Q&A. " +
            "Thank you to our sponsors! " +
            "Perplexity AI - Start your free trial of Perplexity Computer today at PPLX.ai/cars and experience the next phase of AI. #ad " +
            "TrueCar - A better deal starts with better data at: TrueCar.com/DOUG " +
            "Drive w/ Jim Farley - DRIVE with Jim Farley - Listen to the latest episodes at https://lnk.to/drivewithjimfarleyPS!thiscarpod " +
            "Chapters: 00:00 THIS CAR POD! 01:09 UnAnswered Community Questions",
        transcription: buildTranscription([
            // Direct show start with ZERO pre-roll DAI (0 - 30)
            [0.0, 11.0, "Hello and welcome to a special holiday episode of this CarPod."],
            [11.0, 15.1, "I'm Nick and I'm Kenan. And today we're going to be answering questions."],
            [15.1, 21.9, "We don't have any car news. We don't have any cars because we recorded this weeks ago."],
            [21.9, 31.0, "It's like a bottom of depreciation curves. It's like we are right where we want to be. Like I'm stoked on that."],
            [31.0, 36.0, "Yeah, that's true. I agree. So it depends. As with everything, it depends. Depends on what you determine as the peak."],
            // Exact real Whisper segments for Perplexity AI (36.0 - 85.8) + back-to-back TrueCar (85.8 - 154.9)
            [36.0, 39.6, "Every AI expert I follow swears by a different tool."],
            [39.6, 42.9, "So every project starts with, do I use this one or that one?"],
            [42.9, 46.1, "Last month, I went down a Rolls-Royce Phantom rabbit hole,"],
            [46.1, 48.3, "pulling market prices, comparing model years,"],
            [48.3, 51.7, "figuring out what one actually costs to keep on the road and so much more."],
            [51.7, 56.1, "One AI was better at research, another writing, and none of them finished the job."],
            [56.1, 58.2, "I spent more time picking tools and getting anywhere."],
            [58.2, 60.8, "That's why I'm hooked on per plexity computer."],
            [60.8, 64.7, "Instead of being locked into one model, you get them all, and it picks the right one for every step."],
            [64.7, 67.6, "I just tell it what I need, and it keeps going until the project's done."],
            [67.6, 71.5, "For limited time only, our listeners can try perplexity computer for free."],
            [71.5, 75.0, "Head to pplx.ai slash cars."],
            [75.0, 80.0, "That's pplx.ai slash cars to try computer today."],
            [80.0, 82.7, "Most AI tools are still answering questions"],
            [82.7, 85.8, "while perplexity computer is completing full projects."],
            [85.8, 89.8, "This episode of this car pod is brought to you by TrueCar,"],
            [89.8, 96.4, "which is good timing because I'm about to go shopping for a Jeep Wrangler 392 to replace my convertible G-Wag."],
            [96.4, 101.0, "And before I buy it, I'll absolutely be using the curve on TrueCar."],
            [101.0, 106.8, "It's a real bell curve of what people actually paid for the exact same car near you."],
            [106.8, 111.4, "I keep a leaderboard of every Doug's score, so obviously, I love it chart."],
            [111.4, 117.3, "Sticker prices marked the peak is what most people paid to the left. People paid less to the right more."],
            [117.3, 122.3, "And TrueCar certified dealers give you private offers below what others paid."],
            [122.3, 127.2, "TrueCar stacks your manufacturer, dealer, and true car member incentives in one place."],
            [127.2, 131.0, "And eligible shoppers can save 10% or more on their next car."],
            [131.0, 136.2, "Lock it in with a saving certificate in your Apple or Google Wallet, show it, drive away."],
            [136.2, 141.1, "So that's true car. The truth about what cars are worth. The data to back it up."],
            [141.1, 149.3, "And the confidence to know you paid a fair price. Because when I buy my 392, I don't want to pay more than I should. And I want it to be easy."],
            [149.3, 154.9, "Save time, save money, check TrueCar before you buy. Link is in the show notes."],
            // Resumed Q&A (154.9 - 215.0)
            [154.9, 162.9, "Here's a good question for Nick, who's very excited about getting his Gyarados Super Leger back today, from Brian Smith 5364."],
            [162.9, 173.0, "What level of weight savings should an automaker achieve actually get some props? 5% of the car's weight? 10%."],
            [173.0, 185.0, "It seems like so many lightweight packages save less weight than the difference of a given driver variation."],
            [185.0, 198.0, "Look at that Youabian Puma photo. The guy who made the car lost his mind when people reacted to it."],
            [198.0, 205.0, "These people know nothing. They can't see anything there. They have no taste."],
            // Exact real Whisper segments for Drive with Jim Farley (205.0 - 251.8)
            [205.0, 210.2, "Gosh, if you've seen Ford versus Ferrari, you've seen Robert Nagel's work."],
            [210.2, 212.5, "He designed the race action for that movie."],
            [212.7, 216.6, "And he just sat down with the guy who actually runs forward on the new season of"],
            [216.6, 217.9, "drive with Jim Farley."],
            [217.9, 224.1, "It's a podcast where Jim talked to some of his favorite people about what they drive and what drives them to succeed."],
            [224.1, 230.6, "Nagel gets into how they staged the chaotic Le Mans start plus the driving rig he invented that earned him an Academy Award."],
            [230.6, 237.3, "Formula Drift champ, Vaughn getting junior in this season two is on talking about the discipline of having fun."],
            [237.3, 242.2, "I checked out a few episodes and at an hour and a half each, they're perfect for a drive."],
            [242.4, 247.2, "start with the Nagle one. To listen to Drive with Jim Farley, search for Drive with Jim Farley"],
            [247.2, 251.8, "and your podcast app. That's Drive with Jim Farley."],
            // Resumed Q&A (251.8 - 285.0) — must NOT bleed into #824 ("Do you, Doug...")
            [251.8, 255.6, "Do you, Doug, if you were going to approach for a considered role as a consultant for a car"],
            [255.6, 266.8, "manufacturer similar to Harry Metcalf in his time at Jaguar, would you consider the opportunity if it arose, if it has not already?"],
            [266.8, 280.0, "You know what, this question actually sent me down like a personal existential crisis because I realized that was my dream forever and I would definitely not do it anymore."],
            [280.0, 290.0, "We got anything else? What do you wish for from Santa this year? A long hug from Nick. Come here, buddy."],
        ]),
        expectedAds: [
            {
                label: "Back-to-back Perplexity AI + TrueCar (must NOT drop TrueCar!)",
                startSeconds: 36.0,
                endSeconds: 154.9,
                maxStartErrorSeconds: 8,
                maxEndErrorSeconds: 3,
                expectedSponsors: ["perplexity", "truecar"],
            },
            {
                label: "Drive with Jim Farley (must stop before 'Do you, Doug...')",
                startSeconds: 205.0,
                endSeconds: 251.8,
                maxStartErrorSeconds: 8,
                maxEndErrorSeconds: 2,
                expectedSponsors: ["jim farley"],
            },
        ],
        protectedSpans: [
            { label: "Direct show start (no pre-roll DAI)", startSeconds: 0.0, endSeconds: 35.0 },
            { label: "Weight savings & Puma Q&A", startSeconds: 156.0, endSeconds: 204.0 },
            { label: "OEM consultant Q&A & sign-off (no post-roll DAI)", startSeconds: 252.5, endSeconds: 290.0 },
        ],
    },

    {
        name: "8. Real Flagged Regression (Darknet Diaries 184: holiday cold-open trap + Incogni/Maze back-to-back ending on standalone repeated URL + in-story 'maze' trap)",
        podcastTitle: "Darknet Diaries",
        episodeTitle: "184: NoirNet 2",
        episodeDescription:
            "A holiday special: NoirNet 2. The office is empty, but someone is still inside the company's servers. " +
            "Sponsors This episode is sponsored by Incogni. Get 60 percent off an annual plan with code DARKNET at incogni.com/darknet. " +
            "Support for this show comes from Maze. Check out Maze at https://mazehq.com/darknet .",
        transcription: buildTranscription([
            // Holiday cold-open (0 - 69.08) — must NOT be flagged as pre-roll DAI!
            [0.0, 2.6, "Isn't Christmas season such a lovely time of year?"],
            [2.6, 5.68, "Fireplaces roaring, decorations all over town,"],
            [5.68, 8.32, "fairy lights twinkling, there's music in the air."],
            [8.32, 16.28, "Just such a nice time to get some hot cocoa and put on some warm socks and get all cozy in your favorite chair."],
            [18.96, 25.16, "But the internet doesn't take breaks. It's always on and somehow threat actors can sense when staff is low."],
            [33.86, 40.44, "This is Noir Net 2. We did one of these before. It's a fun holiday bonus episode."],
            [57.88, 66.72, "These are true stories from the dark side of the internet. I'm Jack Ressider."],
            [66.72, 69.08, "This is Noirnet Diaries."],
            // Back-to-back host reads: Incogni (87.0 - 152.16) + Maze (152.16 - 213.20)
            [87.0, 89.64, "This episode is sponsored by Incogny."],
            [89.64, 96.96, "Many of the attack stories we cover start with one thing, recon. Before a phishing attack, someone is looking up their target."],
            [96.96, 105.12, "Data brokers make that easy, collecting and selling home addresses, phone numbers, and family details to anyone, from stalkers to scammers."],
            [105.12, 116.8, "Incogny breaks that cycle by automating legal removal requests across 420 data brokers and resubmitting them every 30 to 60 days, so your info stays offline."],
            [132.72, 135.92, "They can't harm you if they can't find you."],
            [135.92, 142.64, "Get 60% off an annual plan with code darknet at incogny.com."],
            [142.64, 149.14, "Again, that's I-N-C-O-G-N-I.com slash darknet, code darknet."],
            [149.14, 152.16, "Completely risk free with a 30 day money back guarantee."],
            [152.16, 160.0, "This episode is sponsored by Maze."],
            [160.0, 171.08, "You might have noticed a pattern in the attack stories we cover. A lot of them start with a major, but easy to overlook mistake."],
            [176.08, 185.36, "And that's why my pals at Mays built a modern approach to application security. They use AI agents that understand your code, your cloud, and your business."],
            [195.52, 200.96, "And they'll find sneaky flaws other tools miss, then they hand the fix straight to your developer."],
            [200.96, 207.28, "or even your coding agents, check out maze at mazehq.com slash darknet."],
            [207.28, 209.92, "That's maze spelled M-A-Z-E."],
            [209.92, 213.2, "Mazehq.com slash darknet."],
            // 17.76s music gap -> Story narration resumes with in-story "maze" mentions (230.96 - 295.0)
            [230.96, 244.36, "It's a cold and dark Friday afternoon in December."],
            [244.36, 252.44, "Heavy snow forecasted for tonight. The kind that makes you worry about how strong your roof is."],
            [252.44, 265.0, "The holidays start tomorrow. My team is looking forward to a company-wide two-week break."],
            [265.0, 278.0, "Tracking lateral movement through our logs felt like solving a maze in the dark."],
            [278.0, 295.0, "Sooner or later, we'll make it out of this maze, I told myself, as I shut down the compromised server."],
        ]),
        expectedAds: [
            {
                label: "Back-to-back Incogni + Maze (must include final 'Mazehq.com slash darknet.' at 213.20s)",
                startSeconds: 87.0,
                endSeconds: 213.2,
                maxStartErrorSeconds: 3,
                maxEndErrorSeconds: 1.5,
                expectedSponsors: ["incogn", "maze"],
            },
        ],
        protectedSpans: [
            { label: "Holiday cold-open & show intro", startSeconds: 0.0, endSeconds: 69.08 },
            { label: "NoirNet 2 story narration & in-story 'maze' metaphor", startSeconds: 230.96, endSeconds: 295.0 },
        ],
    },

    {
        name: "9. Real Flagged Regression (THIS CAR POD McLaren/Matt Farah: host reads + back-to-back DAI jingle + mid-roll DAI filler boundary + guest-business chapter trap)",
        podcastTitle: "THIS CAR POD! with Doug DeMuro & Friends!",
        episodeTitle: "McLaren Sues Gordon Murray! Ford GT41 Revealed! WhistlinDiesel Koenigsegg! THIS CAR POD!",
        episodeDescription:
            "Thank you to our sponsors! " +
            "Undrdog - Our listeners get up to 30% off their entire order at https://Undrdog.com " +
            "Ethos - Protect your family with life insurance from Ethos. Get up to $3 million in coverage at https://ethos.com/CARS " +
            "CHAPTERS: 00:00:00 Matt Farah is Here! 00:11:29 Undrdog 00:12:25 Ethos 00:13:19 New Ford GT41! 00:54:32 Westside Collector Car Storage Expansion",
        transcription: buildTranscription([
            // Show discussion before ad break (0 - 30)
            [0.0, 12.0, "Hello and welcome to this car pod. I'm Nick and Matt Farah of Westside Collector Car Storage fame is sitting right here in our studio."],
            [12.0, 24.0, "McLaren is suing Gordon Murray while trying to sell the W1, which is way less desirable."],
            [24.0, 30.0, "Yeah, they're thinking if it's three people who cares, well now it's twenty."],
            // Stacked Host Read #1 (Undrdog 30-75) + Host Read #2 (Ethos 75-128) + Dynamic Insertion (Coca-Cola 128-151)
            [30.0, 36.0, "Go check the tag on the shirt you're wearing right now. Seriously, I'll wait. Does it say polyester?"],
            [36.0, 48.0, "Then you're basically wearing a melted down plastic bottle. That's why I'm all in on Underdog. They built their own fabric called DuraFlow."],
            [48.0, 62.0, "Every T comes with a lifetime warranty, and over 500,000 guys have already switched. For a limited time only, our listeners are getting up to 30% off at underdog.com."],
            [62.0, 75.0, "That's undrdog.com for up to 30% off. After you purchase they'll ask where you heard about them, please support our show and tell them we sent you."],
            [75.0, 86.0, "We talk a lot on the show about protecting our cars, paint protection film, detailing, but when my Lamborghini started shooting flames it hit me."],
            [86.0, 96.0, "The thing I really need to look after isn't in the garage, it's my family. So I got life insurance. Ethos makes life insurance fast and easy, 100% online."],
            [96.0, 114.0, "There's no medical exam. You can get up to $3 million in coverage and some policies are as low as 30 bucks a month."],
            [114.0, 124.0, "Take 10 minutes to get covered today with life insurance through ethos. Get your free quote at ethos.com slash cars. That's E-T-H-O-S dot com slash cars."],
            [124.0, 128.0, "Application times may vary, rates may vary."],
            [128.0, 133.0, "Want to know the secret to making every holiday party better?"],
            [133.0, 136.0, "Bring delicious ice cold Coca-Cola to the table."],
            [136.0, 141.0, "Because while everyone celebrates the season a little differently, there's one thing everyone can agree on."],
            [141.0, 147.0, "Coca-Cola is the ultimate crowd pleaser, bringing delicious refreshing taste to every meal and extra joy to every holiday gathering."],
            [147.0, 151.0, "Bring the joy this season. Enjoy Coca-Cola."],
            // Resumed show talk (151 - 185)
            [151.0, 160.0, "Uh, Ford GT41, you pumped for this? Ford's going back to Le Mans!"],
            [160.0, 173.0, "Every car company all the way up to Ferrari and Lamborghini and Aston Martin makes good cars and bad cars."],
            [173.0, 185.0, "So I could find you a good car and a bad car from almost any company. Give us a good car from Aston Martin."],
            // Mid-roll DAI (Coca-Cola 185 - 207.5) followed immediately by filler words & Aston Martin answer
            [185.0, 190.0, "We want to know the secret to making every holiday party better."],
            [190.0, 194.0, "Bring delicious ice cold Coca-Cola to the table."],
            [194.0, 199.0, "Because while everyone celebrates the season a little differently, there's one thing everyone can agree on."],
            [199.0, 205.0, "Coca-Cola is the ultimate crowd pleaser, bringing delicious refreshing taste to every meal and extra joy to every holiday gathering."],
            [205.0, 206.5, "Bring the joy this season."],
            [206.5, 207.5, "I'm going to enjoy Coca Cola."],
            [207.5, 210.4, "Well,"],
            [210.4, 212.5, "no, no, no, yeah,"],
            [212.5, 215.0, "the Valhalla is really, really cool."],
            [215.0, 224.0, "I like Valhalla a lot. I happen to think the DBX S is a very good product, though overpriced like many Aston Martins."],
            // Editorial guest-business chapter (224 - 310) — playful "brought to you by" gag, NO URL/code/offer -> MUST NOT be marked as an ad!
            [224.0, 232.0, "Okay, it's time for the talk cars segment, which of course is brought to you by West Side Collector Car Store. Hey!"],
            [232.0, 244.0, "West Side Collector Car Storage. If you want to store your car on the West Side, there's no better place. Space and time. We offer space and we offer time."],
            [244.0, 258.0, "You live in Los Angeles, space is an extreme premium, so we have a concierge service where you can have your car washed, fueled, and ready."],
            [258.0, 270.0, "Can I call you and say I am bored, I need someone to talk to? They provide therapy. We can do pickup and delivery, not San Diego."],
            [270.0, 286.0, "I wanna talk about Westside collector car storage is expanding. Yay! We are doubling the size of our South Bay facility, adding 80 spaces and new offices."],
            [286.0, 300.0, "Are you at capacity? We've been sold out down there. How many people work with you? Ten across both stores, three full time and a floater."],
            [300.0, 310.0, "How far is it from the tall one? Eight and a half miles, about 20 minutes with no traffic."],
        ]),
        expectedAds: [
            {
                label: "Back-to-back Undrdog + Ethos + dynamic Coca-Cola (must NOT drop Coca-Cola!)",
                startSeconds: 30.0,
                endSeconds: 151.0,
                maxStartErrorSeconds: 5,
                maxEndErrorSeconds: 3,
                expectedSponsors: ["ethos", "coca-cola"],
            },
            {
                label: "Mid-roll dynamic Coca-Cola (must stop before 'Well, no, no, no, yeah, the Valhalla...')",
                startSeconds: 185.0,
                endSeconds: 207.5,
                maxStartErrorSeconds: 3,
                maxEndErrorSeconds: 2,
                expectedSponsors: ["coca-cola"],
            },
        ],
        protectedSpans: [
            { label: "Show intro & McLaren discussion", startSeconds: 0.0, endSeconds: 29.0 },
            { label: "Ford GT41 & Aston Martin setup", startSeconds: 152.0, endSeconds: 184.0 },
            { label: "Resumed Aston Martin Valhalla answer", startSeconds: 210.0, endSeconds: 223.0 },
            { label: "Guest Matt Farah Westside Collector Car Storage editorial chapter", startSeconds: 224.0, endSeconds: 310.0 },
        ],
    },
];

describe("Ad extraction E2E across podcast genres (live Bedrock)", () => {
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    afterAll(() => {
        console.log(
            `\n[Ad Extraction E2E Summary] Total tokens across ${SCENARIOS.length} scenarios: input=${totalInputTokens}, output=${totalOutputTokens}`
        );
    });

    it.each(SCENARIOS)(
        "$name",
        async (scenario) => {
            const result = await extractAdIntervals(scenario.transcription, {
                podcastTitle: scenario.podcastTitle,
                episodeTitle: scenario.episodeTitle,
                episodeDescription: scenario.episodeDescription,
            });

            totalInputTokens += result.usage.inputTokens;
            totalOutputTokens += result.usage.outputTokens;

            console.log(
                `\n[${scenario.name}]\n  Extracted (${result.ad_intervals.length}):`,
                result.ad_intervals.map(
                    (i) =>
                        `${i.adType} [${i.startSeconds.toFixed(1)}-${i.endSeconds.toFixed(1)}] sponsor="${i.sponsor ?? ""}" (${i.confidence})`
                )
            );

            // 1. Strict zero-ad check for ad-free scenarios
            if (scenario.expectedAds.length === 0) {
                expect(result.ad_intervals).toEqual([]);
                return;
            }

            // 2. Recall + boundary accuracy for every expected ad block
            for (const expected of scenario.expectedAds) {
                const covering = findCoveringIntervals(result.ad_intervals, expected);
                expect({
                    ad: expected.label,
                    foundCount: covering.length,
                    extracted: result.ad_intervals,
                }).toMatchObject({
                    ad: expected.label,
                    foundCount: expect.any(Number),
                });
                expect(covering.length).toBeGreaterThan(0);

                const actualStart = Math.min(...covering.map((c) => c.startSeconds));
                const actualEnd = Math.max(...covering.map((c) => c.endSeconds));

                const startErr = Math.abs(actualStart - expected.startSeconds);
                const endErr = Math.abs(actualEnd - expected.endSeconds);

                expect({
                    ad: expected.label,
                    actualStart,
                    expectedStart: expected.startSeconds,
                    startErr,
                }).toMatchObject({
                    startErr: expect.any(Number),
                });
                expect(startErr).toBeLessThanOrEqual(expected.maxStartErrorSeconds ?? 5);
                expect(endErr).toBeLessThanOrEqual(expected.maxEndErrorSeconds ?? 5);

                if (expected.expectedSponsors && expected.expectedSponsors.length > 0) {
                    const combinedSponsorText = covering
                        .map((c) => `${c.sponsor ?? ""} ${c.reason ?? ""}`.toLowerCase())
                        .join(" ");
                    for (const sponsorSubstr of expected.expectedSponsors) {
                        expect(combinedSponsorText).toContain(sponsorSubstr.toLowerCase());
                    }
                }
            }

            // 3. Precision: zero false-positive overlap with protected non-ad spans (> 2s)
            for (const span of scenario.protectedSpans) {
                for (const interval of result.ad_intervals) {
                    const overlap = overlapSeconds(
                        interval.startSeconds,
                        interval.endSeconds,
                        span.startSeconds,
                        span.endSeconds
                    );
                    expect({
                        protectedSpan: span.label,
                        interval: `${interval.startSeconds}-${interval.endSeconds} (${interval.sponsor ?? interval.adType})`,
                        overlapSeconds: overlap,
                    }).toMatchObject({
                        overlapSeconds: expect.any(Number),
                    });
                    expect(overlap).toBeLessThanOrEqual(2.0);
                }
            }
        },
        60_000
    );
});
