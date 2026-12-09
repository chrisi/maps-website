import {
  Action,
  type DataCartridge,
  type Mission,
  type Ppt,
  type Target,
  type Waypoint
} from "@/model/mission.ts";
import {useGlobalStore} from "@/stores/global.ts";
import {useSettingsStore} from "@/stores/settings.ts";
import type {Point2D} from "@/model/base.ts";
import type {Briefing} from "@/model/briefing.ts";
import {feetToLatLong, getFlightHours, rad2deg, vector} from "@/scripts/math.ts";
import {getCallsignByFreq} from "@/data/radio.ts";
import {parseBriefingString} from "@/scripts/BriefingParser.ts";

export class MissionManager {

  private boundsPadding = 0.1;
  private steerpointIdx = 0;

  private dataCartridge?: DataCartridge;
  private briefing?: Briefing;
  private mission?: Mission;
  private global = useGlobalStore();
  private settings = useSettingsStore();

  private missionLoaded: boolean = false;

  // original ini content and bookkeeping for exporting a modified ini
  private iniFileName = "";
  private iniLines: string[] = [];
  private targetLineIdx = new Map<Target, number>();
  private movedTargets = new Set<Target>();

  private dataCartridgeEventHandler: ((type: string) => void)[] = [];

  public onDataCartridgeEvent(cb: ((type: string) => void)) {
    this.dataCartridgeEventHandler.push(cb);
  }

  public loadBriefing(title: string, content: string) {
    this.briefing = parseBriefingString(content)
  }

  public loadDataCartridge(title: string, ini: string[]) {
    this.steerpointIdx = 0;
    this.dataCartridge = {
      targets: [],
      ppts: [],
      lines: [],
      radio: []
    }

    this.mission = {
      title: title,
      route: [],
      package: {
        num: 1,
        flights: [],
        chx: [15, 16, 17, 18, 19],      // Y-band positive and X-band negative
        callsign: 0,
        seat: 1,
        fuel: 7000,
        bingo: 1000
      },
      centroid: {x: 0, y: 0, n: 0},
      changed: false
    }

    this.iniFileName = title;
    this.iniLines = [...ini];
    this.targetLineIdx.clear();
    this.movedTargets.clear();

    ini.forEach((line, idx) => {
        if (line.startsWith('title')) this.addTitle(line)
        if (line.startsWith('ppt_')) this.addPrePlannedThreat(line);
        if (line.startsWith('lineSTPT_')) this.addLineSteerPoint(line);
        if (line.startsWith('target_')) {
          const tgt = this.addTarget(line);
          if (tgt) this.targetLineIdx.set(tgt, idx);
        }
        if (line.includes('HF_', 1) && !line.includes('COMMENT', 4)) this.addRadio(line);
      }
    )

    // // Now Determine Route Information
    this.initializeRoute(9, 350);
    this.initializePackage();

    this.mission!.changed = true;
    this.missionLoaded = true;

    this.global.currentWaypoint = this.mission.route![0]
    this.settings.viz.ms = true;

    this.dataCartridgeEventHandler.forEach(cb => cb("loaded"))
  }

  // Calculate and return the Centroid of the Mission
  public getCentroid(): Point2D {
    return {
      x: this.mission!.centroid.x / this.mission!.centroid.n,
      y: this.mission!.centroid.y / this.mission!.centroid.n
    }
  }

  public getBounds(): { min: Point2D, max: Point2D } {
    if (!this.mission || this.mission.route.length === 0) {
      return {
        min: {x: 0, y: 0},
        max: {x: 0, y: 0}
      }
    }

    const cutIndex = this.mission.route.findIndex(wpt => wpt.tgt.action === 7)
    const cutRoute = cutIndex !== -1 ? this.mission.route.slice(0, cutIndex + 1) : this.mission.route

    const firstTgt = cutRoute[0]!.tgt;
    let minX = firstTgt.x;
    let maxX = firstTgt.x;
    let minY = firstTgt.y;
    let maxY = firstTgt.y;

    cutRoute.forEach(wp => {
      minX = Math.min(minX, wp.tgt.x);
      maxX = Math.max(maxX, wp.tgt.x);
      minY = Math.min(minY, wp.tgt.y);
      maxY = Math.max(maxY, wp.tgt.y);
    });

    const dx = maxX - minX;
    const dy = maxY - minY;

    return {
      min: {
        x: minX - (dx * this.boundsPadding),
        y: minY - (dy * this.boundsPadding)
      },
      max: {
        x: maxX + (dx * this.boundsPadding),
        y: maxY + (dy * this.boundsPadding)
      }
    }
  }

  public getSteerpointType(wp: Waypoint) {
    return (this.isTargetWaypoint(wp.tgt) ? "TGT" : "STPT");
  }

  public isMissionLoaded(): boolean {
    return this.missionLoaded;
  }

  public getMission(): Mission {
    return this.mission!;
  }

  public getDataCartridge(): DataCartridge {
    return this.dataCartridge!;
  }

  // Move a target to a new world position (map pixels) and update all derived route data.
  public moveTarget(tgt: Target, pos: Point2D) {
    const res = this.global.map!.resolution
    tgt.x = pos.x
    tgt.y = pos.y
    tgt.pos = feetToLatLong(this.global.map!.projection, {x: pos.x * res, y: (this.global.map!.pixels - pos.y) * res})
    this.movedTargets.add(tgt)
    this.recalculateRoute()
    this.recalculateCentroid()
    this.mission!.changed = true
    this.dataCartridgeEventHandler.forEach(cb => cb("changed"))
  }

  // true if steerpoints were modified since the ini was loaded
  public hasRouteChanges(): boolean {
    return this.movedTargets.size > 0
  }

  // Suggested file name for downloading the modified ini
  public getIniFileName(): string {
    const name = this.iniFileName.trim() || "mission"
    return name.toLowerCase().endsWith(".ini") ? name : `${name}.ini`
  }

  // Returns the originally loaded ini with the coordinates of moved targets replaced.
  // All other lines (and all other fields of target lines) are kept untouched.
  public exportIni(): string {
    const res = this.global.map!.resolution
    const lines = [...this.iniLines]
    this.movedTargets.forEach(tgt => {
      const idx = this.targetLineIdx.get(tgt)
      if (idx === undefined) return
      const line = lines[idx]!
      const cr = line.endsWith("\r") ? "\r" : ""
      const eq = line.indexOf("=")
      const data = line.substring(eq + 1, line.length - cr.length).split(",")
      // ini order is: north (y feet), east (x feet), ...
      data[0] = ((this.global.map!.pixels - tgt.y) * res).toFixed(6)
      data[1] = " " + (tgt.x * res).toFixed(6)
      lines[idx] = line.substring(0, eq + 1) + data.join(",") + cr
    })
    return lines.join("\n")
  }

  // Recalculate leg distance, course and time over steerpoint after target positions changed.
  private recalculateRoute() {
    const route = this.mission!.route
    const tgts = this.dataCartridge!.targets
    let tos = route[0]?.tos ?? 0
    route.forEach((wp, i) => {
      const tgtFrom = tgts[i]!
      const tgtTo = tgts[i + 1]!
      const leg = vector({x: tgtFrom.x, y: tgtFrom.y}, {x: tgtTo.x, y: tgtTo.y})
      wp.tos = tos
      wp.dist = leg.mag / this.global.map!.px2nm
      wp.crs = rad2deg(leg.dir)
      tos += getFlightHours(wp.spd, wp.dist) + tgtFrom.duration / 60
    })
  }

  private recalculateCentroid() {
    const c = {x: 0, y: 0, n: 0}
    this.dataCartridge!.targets.forEach(t => {
      if (t.x != 0 && t.y != 0) {
        c.x += t.x
        c.y += t.y
        c.n += 1
      }
    })
    this.mission!.centroid = c
  }

  private initializeRoute(tos: number, speed: number) {
    const tgts = this.dataCartridge!.targets
    for (let i = 1; i < this.dataCartridge!.targets.length; i++) {
      const tgtFrom = tgts[i - 1]!
      const tgtTo = tgts[i]!
      const ptFrom = {x: tgtFrom.x, y: tgtFrom.y}
      const ptTo = {x: tgtTo.x, y: tgtTo.y}
      const leg = vector(ptFrom, ptTo)
      const time = getFlightHours(speed, leg.mag / this.global.map!.px2nm)
      const extra = tgtFrom.duration / 60
      const waypoint: Waypoint =
        {
          no: i,
          tgt: tgtFrom,
          tos: tos,
          dist: leg.mag / this.global.map!.px2nm,
          crs: rad2deg(leg.dir),
          spd: speed
        }

      this.mission!.route.push(waypoint)

      // Determine TOS for the next Waypoint
      tos += time + extra;
    }
  }

  private initializePackage() {
    // Check if this is Callsign.ini
    // There will be no UHF/VHF
    if (this.dataCartridge!.radio.length != 40) return;

    for (let i = 0; i < 5; i++) {
      // Set Values
      const callsign = getCallsignByFreq(this.dataCartridge!.radio[34 + i]!.freq);
      if (callsign)
        this.mission!.package.flights.push(callsign);
    }
  }

  // Parse and create ppt object
  private addPrePlannedThreat(line: string) {
    const res = this.global.map!.resolution
    const data = line.substring(line.indexOf("=") + 1).split(",");
    if (data.length < 3) return;
    const rx = parseFloat(data[1]!)
    const ry = parseFloat(data[0]!)
    if (rx == 0 && ry == 0) return;
    const ppt: Ppt = {
      x: rx / res,
      y: this.global.map!.pixels - ry / res,
      z: parseFloat(data[2]!),
      radius: parseFloat(data[3]!) / res,
      desc: (data[4] ?? "threat").trim()
    }
    this.dataCartridge!.ppts.push(ppt);
  }

  // Parse and create line object
  private addLineSteerPoint(line: string) {
    const res = this.global.map!.resolution
    const data = line.substring(line.indexOf("=") + 1).split(",");
    if (data.length < 2) return;
    const rx = parseFloat(data[1]!)
    const ry = parseFloat(data[0]!)
    if (rx == 0 && ry == 0) return;
    const lsp: Point2D = {
      x: rx / res,
      y: this.global.map!.pixels - ry / res
    }
    this.dataCartridge!.lines.push(lsp);
  }

  // Parse and create Target object
  private addTarget(line: string): Target | undefined {
    const res = this.global.map!.resolution
    const data = line.substring(line.indexOf("=") + 1).split(",");
    if (data.length < 3) return;
    const rx = parseFloat(data[1]!)
    const ry = parseFloat(data[0]!)
    if (rx == 0 && ry == 0) return;
    const pos = feetToLatLong(this.global.map!.projection, {x: rx, y: ry});

    let alt = 33000;

    if (this.briefing) {
      const sp = this.briefing.steerpoints![this.steerpointIdx]!;
      this.steerpointIdx++;
      if (sp.altitude == "--")
        alt = 0 // TODO: ground, not necessarily zero, get from profile
      else
        alt = Number(sp.altitude)
    }

    const target: Target = {
      pos: pos,
      x: rx / res,
      y: this.global.map!.pixels - ry / res,
      z: alt,
      data: parseFloat(data[2]!),
      action: parseInt(data[3]!),
      desc: data[4] ?? "Not set",
      duration: -1
    }
    target.duration = this.getTargetDuration(target.action)

    this.dataCartridge!.targets.push(target);

    // Check for addition to Centroid
    if (target.x != 0 && target.y != 0) {
      this.mission!.centroid.x += target.x;
      this.mission!.centroid.y += target.y;
      this.mission!.centroid.n += 1;
    }
    return target;
  }

  // Parse and create Radio object
  private addRadio(line: string) {
    const data = line.split("=")
    this.dataCartridge!.radio.push({id: data[0]!, freq: parseInt(data[1]!)})
  }

  // Add title if found in file (Mission.ini)
  private addTitle(line: string) {
    this.mission!.title = line.substring(line.indexOf("=") + 1);
  }

  // Check if the waypoint index is of target type
  private isTargetWaypoint(stpt: Target): boolean {
    switch (stpt.action) {
      case Action.Target:
      case Action.CAP:
      case Action.Grnd_Attack:
      case Action.Surf_Attack:
      case Action.Strike:
      case Action.Bomb:
      case Action.SEAD:
      case Action.S_D:
      case Action.Recon:
      case Action.Sweep:
        return true
      default:
        return false
    }
  }

  private getTargetDuration(action: number): number {
    switch (action) {
      case Action.CAP:
        return 15;
      case Action.Holding_Pt:
        return 4;
      case Action.Refuel:
        return 20;
      default:
        return 0;
    }
  }

  //TODO: moved here from overlay draw, better integrate once on import instead of every redraw
  private validPoint(pt: Point2D) {
    return (pt.x > 0 || pt.y < this.global.map!.pixels)
  }
}
