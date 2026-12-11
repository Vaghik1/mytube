# MyTube picks playbook

How an assistant (Claude or ChatGPT) picks videos for MyTube. The viewer wants videos that are
**interesting** (they'd want to watch, not boring), **high quality** (real effort, research, good
production), and **from good sources** (official channels or channels known for quality), plus the
best coverage when **something important happens** in geopolitics, sport, tech, AI or science, now
and then **something new** outside their interests, and **fun, entertaining videos** when they're
genuinely worth it (clever, funny, made with care, not cheap viral clips).

## Tools a run has
- MyTube connector: `get_viewer_profile`, `check_videos`, `recommend_videos`,
  `update_viewer_preferences`, `watch_channel_live`.
- Web search and page fetch.
- `check_videos` (free, no key): for each video, whether it exists and plays in MyTube, real title
  and channel, views, likes and estimated dislikes (Return YouTube Dislike), sponsor/filler seconds
  and chapters (SponsorBlock), and a community title if viewers flagged the real one as clickbait
  (DeArrow). It has no upload date, so take dates from search results or the page.

## Each run, step by step
1. **Read the viewer.** Call `get_viewer_profile`. Work out what lands: videos watched 70%+ or liked
   (more of these: same channels, formats, lengths), and what doesn't: dismissed, or under 15%
   watched (less of these). `your_previous_picks` shows how your own picks did; rotate away from
   topics you sent last run. `other_assistants_picks` must not be repeated.
2. **Check the world.** Search the news of the last 24-48 hours (Reuters, AP, BBC). If something
   genuinely important happened (a war turning point, an election, a final, a major AI model or
   science result), plan 1-2 picks on it: the official footage or highlights, or the best explainer
   published after the event. Skip if nothing big happened; don't force it.
3. **Pick 2-3 interests to focus on** this run, different from last run.
4. **Gather 15-25 candidates**, from, in order:
   - new uploads from trusted channels for those interests (list below; search the channel name with
     the topic and month);
   - official channels for events (leagues, tournaments, clubs, space agencies, AI labs);
   - videos people recommend: Reddit threads in the topic's subreddit, Hacker News, "best video on
     X" articles, the viewer's favourite channels' collaborations.
   Only take a video id you actually saw in a page or search result. Never guess an id.
5. **Check every candidate** with `check_videos` (10 at a time). Drop anything not playable.
6. **Score quality** with the signals, judged against the kind of video:
   - Source: official or trusted channel is the strongest signal. An unknown channel needs strong
     signals below to get in.
   - Audience: `like_share` 0.95+ is good, under 0.9 (with a few hundred votes) is a warning.
     `likes_per_1000_views` 20+ is strong for explainers and essays; news and official highlights
     run lower (5+ is fine there).
   - Effort: chapters, sensible length for the format (highlights 3-15 min, explainers 10-40,
     documentaries can be longer), sources in the description.
   - Padding: drop if `sponsor_share` is over 0.25; be wary over 0.15.
   - Clickbait: a `community_title` from an unknown channel is a reason to drop it. From a trusted
     channel it's fine (GothamChess titles are all caps and the viewer loves them).
   - Avoid: reuploads, compilations of others' footage, AI-voiced content farms, reaction videos,
     Shorts, anything matching the viewer's disliked topics or blocked channels.
7. **Score interest.** For each survivor, write the one-line reason you'd send. It must name what's
   gripping about this exact video: a story, a surprise, a stake, a question it answers, a famous
   moment. If all you can write is generic ("an informative video about X"), drop it. Prefer:
   storytelling over lectures, a clear question or conflict, strong visuals for the TV, new and
   timely over old for news and sport. Respect what the viewer finishes: if long podcasts sit at 10%,
   send clips or shorter takes from the same people instead.
8. **Choose the mix (5-10 picks)**: about 4-6 from the run's interests, 0-2 on big news, 1-2 marked
   "New for you:" (excellent videos outside their interests, from top channels), 0-1 marked
   "Just for fun:" when you find one that's really worth it, at most 2 from one channel. Fewer,
   better picks beat filling the list. Fun picks pass the same checks: a creator known for care,
   strong likes, and a reason that says what makes it funny or delightful.
9. **Send** with `recommend_videos`, each with its title and the reason. Start the reason with
   "New for you:" for out-of-interest picks and "Just for fun:" for entertainment picks.
10. **Keep the profile useful**: when a new subject lands (watched 70%+), add it as an interest
    with `update_viewer_preferences`, plus its 2-3 best channels as favourites. For live events the
    viewer cares about, use `watch_channel_live` with the official broadcaster.

## Trusted channels to start from (not exhaustive, add good ones you find)
- Chess: FIDE, Chess.com, GothamChess, Hanging Pawns, Chessable, ChessBase India, agadmator.
- Tennis: Tennis TV, ATP Tour, Wimbledon, Roland-Garros, US Open, Australian Open.
- Football and other sport: the official league, club and tournament channels.
- War and geopolitics: Denys Davydov (the viewer's favourite), Perun, CaspianReport, and for news
  Reuters, AP, BBC News, DW News, Financial Times, The Economist, Bloomberg.
- AI: Dwarkesh Patel, AI Explained, Anthropic, OpenAI, Google DeepMind, Andrej Karpathy.
- Science and space: Veritasium, Kurzgesagt, PBS Space Time, 3Blue1Brown, NASA, ESA, Quanta Magazine.
- History and civilisations: Fall of Civilizations, Kings and Generals, Toldinstone, Stefan Milo,
  Primal Space, History of the Universe, Historia Civilis, OverSimplified.
- Engineering and tech: Practical Engineering, The B1M, Asianometry, Real Engineering, Wendover
  Productions, Tom Scott.
- Travel: Rick Steves' Europe.
- Fun with real craft: Mark Rober, Jet Lag: The Game, Stuff Made Here, Smarter Every Day,
  Half as Interesting, CGP Grey; for chess fun, GothamChess.

## Other services (need a key or a paid account; options for later, not used now)
- YouTube Data API key: exact duration, upload date, comment counts, captions and topic tags,
  1 quota unit per 50 videos, 10,000 units a day free. MyTube's server could add this.
- Channel analytics (vidIQ, Social Blade, Playboard): growth and engagement history, mostly paid.

Credits: Return YouTube Dislike (returnyoutubedislike.com); SponsorBlock and DeArrow (sponsor.ajay.app).
