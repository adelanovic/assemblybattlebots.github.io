/*
 * tournament.js — Scoring for a tournament: several free-for-all rounds with
 * the same robots. No DOM access; app.js runs the rounds and shows the results.
 *
 *   placements(world)   who finished where in a finished match
 *   standings(players)  totals over all rounds so far, best first
 */
(function (BB) {
  'use strict';

  const POINTS = [3, 2, 1]; // for 1st, 2nd and 3rd place

  const pointsFor = (place) => (place ? POINTS[place - 1] || 0 : 0);

  /**
   * Finishing order of a match: [{ robot, place }], best first. Survivors come first, by
   * health; then destroyed robots, the last one standing longest first. Equal robots (the
   * same health at the time limit, or destroyed on the same tick) share a place: 1, 1, 3.
   */
  function placements(world) {
    const compare = (a, b) => (a.alive !== b.alive ? (a.alive ? -1 : 1)
      : a.alive ? b.health - a.health : b.diedTick - a.diedTick);
    const order = [...world.robots].sort(compare);
    const out = [];
    order.forEach((robot, i) => {
      const tied = i > 0 && compare(order[i - 1], robot) === 0;
      out.push({ robot, place: tied ? out[i - 1].place : i + 1 });
    });
    return out;
  }

  /**
   * Totals for `players` ([{ places: [1, 3, null, ...] }], null = sat that round out), best
   * first, each with { points, wins, rank } added. Most points wins, then most 1st places;
   * players equal on both share a rank.
   */
  function standings(players) {
    const compare = (a, b) => b.points - a.points || b.wins - a.wins;
    const rows = players.map((p) => ({
      ...p,
      points: p.places.reduce((sum, place) => sum + pointsFor(place), 0),
      wins: p.places.filter((place) => place === 1).length,
    })).sort(compare);
    rows.forEach((row, i) => { row.rank = i > 0 && compare(rows[i - 1], row) === 0 ? rows[i - 1].rank : i + 1; });
    return rows;
  }

  BB.tournament = { POINTS, pointsFor, placements, standings };
})(globalThis.BB = globalThis.BB || {});
