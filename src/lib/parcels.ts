// Survey parcels from the re-survey village map (public/land/<village>/parcels.json, built by
// scripts/build_parcels.py). Every parcel is a neutral outline with its number; which ones are
// "mine" is decided in the browser from the private My land list.
//
// A notice's survey number is placed on a parcel: the exact number first ("260/1"), else the
// nearest parent ("260/1/p1" -> "260/1"), else the original survey ("118/p2" -> "118"). Numbers the
// map shows in places far apart are ambiguous: they are only placed when the person's own pin
// falls inside one of them.

import { useEffect, useState } from 'react';
import type { PinMap, SurveyPin } from './land';
import { normaliseSurvey } from './land';

export interface Parcel {
  /** Survey number as printed on the map, normalised (Gujarati digits -> ASCII, પૈકી -> p). */
  n: string;
  /** Area in m², measured from the drawing. */
  a: number;
  /** Label point [lng, lat]. */
  l: [number, number];
  /** Outer rings, [lng, lat] pairs. More than one when the number has several pieces. */
  r: number[][][];
  /** 1 when the pieces lie far apart (ambiguous number). */
  x?: 1;
}

export interface ParcelFile {
  version: number;
  village: string;
  source: string;
  caveat: string;
  built: string;
  parcels: Parcel[];
  unnumbered: { a: number; r: number[][][] }[];
  named: { name: string; a: number; r: number[][][] }[];
}

export interface ParcelManifest {
  village: string;
  parcelsUrl: string;
  counts: { parcels: number; unnumbered: number; named: number };
  source: string;
  caveat: string;
  built: string;
  /** Original map image and where its corners sit ([lng, lat]). */
  image?: {
    url: string;
    width: number;
    height: number;
    corners: { ll: [number, number]; lr: [number, number]; ur: [number, number]; ul: [number, number] };
  };
}

export type ParcelIndex = Map<string, Parcel>;

/** International acre. */
export const SQ_M_PER_ACRE = 4046.8564224;

/** "7.57" acres from m²; one decimal from 10 acres up. */
export function formatAcres(m2: number): string {
  const a = m2 / SQ_M_PER_ACRE;
  return a >= 10 ? a.toFixed(1) : a.toFixed(2);
}

export function indexParcels(file: ParcelFile | null): ParcelIndex {
  return new Map((file?.parcels ?? []).map((p) => [p.n, p]));
}

export function insideRing(pt: { lat: number; lng: number }, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > pt.lat !== yj > pt.lat && pt.lng < ((xj - xi) * (pt.lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function ringCentre(ring: number[][]): { lat: number; lng: number } {
  return { lng: ring.reduce((s, p) => s + p[0], 0) / ring.length, lat: ring.reduce((s, p) => s + p[1], 0) / ring.length };
}

export interface Located {
  parcel: Parcel;
  /** exact: the parcel has this number; part: a parent number (e.g. 260/1 for 260/1/p1). */
  kind: 'exact' | 'part';
  /** Index of the piece meant, when the number has several. */
  ring: number | null;
  /** Ambiguous and no pin to choose a piece: no position. */
  ambiguous: boolean;
  /** Where to put the survey on the map; null when ambiguous. */
  at: { lat: number; lng: number } | null;
}

/** The parcel a survey number refers to, or null when the map has no such number. */
export function locateSurvey(index: ParcelIndex, survey: string, pin?: SurveyPin): Located | null {
  if (index.size === 0) return null;
  const parts = normaliseSurvey(survey).split('/');
  for (let k = parts.length; k >= 1; k--) {
    const key = parts.slice(0, k).join('/');
    const parcel = index.get(key);
    if (!parcel) continue;
    const kind = k === parts.length ? 'exact' : 'part';
    if (!parcel.x) {
      return { parcel, kind, ring: parcel.r.length === 1 ? 0 : null, ambiguous: false, at: { lng: parcel.l[0], lat: parcel.l[1] } };
    }
    const hit = pin ? parcel.r.findIndex((r) => insideRing(pin, r)) : -1;
    if (hit >= 0) return { parcel, kind, ring: hit, ambiguous: false, at: ringCentre(parcel.r[hit]) };
    return { parcel, kind, ring: null, ambiguous: true, at: null };
  }
  return null;
}

/**
 * Positions for survey numbers without a pin of their own, taken from the village map, so that
 * "near my land" works for every notice the map can place. Pins set by the person always win.
 */
export function parcelPins(index: ParcelIndex, surveys: Iterable<string>, pins: PinMap): PinMap {
  const out: PinMap = {};
  for (const s of surveys) {
    if (pins[s] || out[s]) continue;
    const loc = locateSurvey(index, s);
    if (loc?.at) out[s] = { ...loc.at, note: loc.kind === 'exact' ? `Village map, parcel ${loc.parcel.n}` : `Village map, part of parcel ${loc.parcel.n}` };
  }
  return out;
}

export type ParcelState = { status: 'none' | 'loading' | 'ready' | 'error'; file: ParcelFile | null };

/** Loads the parcel file once in the browser (it is ~0.5 MB, so it is not in the page itself). */
export function useParcels(manifest: ParcelManifest | undefined): ParcelState {
  const [state, setState] = useState<ParcelState>({ status: manifest ? 'loading' : 'none', file: null });
  useEffect(() => {
    if (!manifest) return;
    let alive = true;
    fetch(manifest.parcelsUrl)
      .then((r) => (r.ok ? (r.json() as Promise<ParcelFile>) : Promise.reject(new Error(String(r.status)))))
      .then((file) => alive && setState({ status: 'ready', file }))
      .catch(() => alive && setState({ status: 'error', file: null }));
    return () => {
      alive = false;
    };
  }, [manifest]);
  return state;
}
