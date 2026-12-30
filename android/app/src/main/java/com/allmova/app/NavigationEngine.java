package com.allmova.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Pure, Android-free navigation maths for the screen-off engine.
 *
 * The foreground service must keep guiding while the WebView is frozen, so the
 * rules of the Fase A web layer (`turnNotifications.ts` and
 * `useGuideProgress.ts`) are mirrored here: projection onto the guide polyline,
 * off-route hysteresis, an arrival radius, adaptive per-sport trigger distances
 * and at most two alerts per maneuver. Keeping the maths free of Android APIs
 * leaves the service a thin notification/TTS shell.
 *
 * Everything is exercised per GPS fix on the location thread, so the route is
 * prepared once (cumulative distances included) and every lookup is a linear
 * scan over the polyline.
 */
final class NavigationEngine {

    /** Enter/leave radii and arrival radius, identical to the web layer. */
    static final double OFF_ROUTE_ENTER_METERS = 45d;
    static final double OFF_ROUTE_EXIT_METERS = 35d;
    static final double ARRIVAL_RADIUS_METERS = 30d;
    static final long OFF_ROUTE_COOLDOWN_MS = 60000L;

    /** A bike covers 150 m in ~20 s; on foot the junction is visible at 50 m. */
    static final double CYCLING_APPROACH_METERS = 150d;
    static final double CYCLING_EXECUTE_METERS = 30d;
    static final double ON_FOOT_APPROACH_METERS = 50d;
    static final double ON_FOOT_EXECUTE_METERS = 15d;

    /** Approach then execute: a maneuver never fires a third time. */
    private static final int STAGE_NONE = 0;
    private static final int STAGE_APPROACH = 1;
    private static final int STAGE_EXECUTE = 2;

    /** The rider must be a little way into the route before "arrived" can fire. */
    private static final double ARRIVAL_MIN_PROGRESS = 0.05d;

    private static final double METERS_PER_DEGREE_LAT = 110574d;
    private static final double EARTH_RADIUS_METERS = 6371000d;

    private static final String BULLET = " \u2022 ";
    private static final String ARROW_LEFT = "\u21B0";
    private static final String ARROW_SLIGHT_LEFT = "\u2196";
    private static final String ARROW_RIGHT = "\u21B1";
    private static final String ARROW_SLIGHT_RIGHT = "\u2197";
    private static final String ARROW_UTURN = "\u21BA";
    private static final String ARROW_STRAIGHT = "\u2191";
    private static final String WARNING = "\u26A0\uFE0F";
    private static final String CHECK = "\u2713";

    private NavigationEngine() {}

    static final class Turn {
        final double alongMeters;
        final String direction;
        final String instruction;
        final String streetName;

        Turn(double alongMeters, String direction, String instruction, String streetName) {
            this.alongMeters = alongMeters;
            this.direction = direction == null || direction.trim().isEmpty()
                    ? "straight"
                    : direction.trim();
            this.instruction = instruction == null || instruction.trim().isEmpty()
                    ? label(this.direction)
                    : instruction.trim();
            this.streetName = streetName == null || streetName.trim().isEmpty()
                    ? null
                    : streetName.trim();
        }
    }

    /** The guide polyline with its cumulative distances pre-computed. */
    static final class Route {
        final List<double[]> points;
        final double[] cumulative;
        final double totalMeters;
        final List<Turn> turns;

        private Route(List<double[]> points, List<Turn> turns) {
            this.points = points;
            this.turns = turns;
            this.cumulative = new double[points.size()];
            double total = 0d;
            for (int index = 1; index < points.size(); index += 1) {
                total += haversine(points.get(index - 1), points.get(index));
                cumulative[index] = total;
            }
            this.totalMeters = total;
        }
    }

    /** The projection of one GPS fix onto the guide polyline. */
    static final class Progress {
        final double alongMeters;
        final double remainingMeters;
        final double progress;
        final double distanceToRouteMeters;
        final double distanceToFinishMeters;
        final int nextTurnIndex;
        final Turn nextTurn;
        final double distanceToNextTurnMeters;

        Progress(
                double alongMeters,
                double remainingMeters,
                double progress,
                double distanceToRouteMeters,
                double distanceToFinishMeters,
                int nextTurnIndex,
                Turn nextTurn,
                double distanceToNextTurnMeters) {
            this.alongMeters = alongMeters;
            this.remainingMeters = remainingMeters;
            this.progress = progress;
            this.distanceToRouteMeters = distanceToRouteMeters;
            this.distanceToFinishMeters = distanceToFinishMeters;
            this.nextTurnIndex = nextTurnIndex;
            this.nextTurn = nextTurn;
            this.distanceToNextTurnMeters = distanceToNextTurnMeters;
        }
    }

    /** One thing worth buzzing the wrist and speaking about. */
    static final class Alert {
        static final int KIND_TURN = 0;
        static final int KIND_OFF_ROUTE = 1;
        static final int KIND_BACK_ON_ROUTE = 2;
        static final int KIND_ARRIVED = 3;

        final int kind;
        final String stage;
        final Turn turn;
        final double distanceMeters;
        final double remainingMeters;

        private Alert(int kind, String stage, Turn turn, double distanceMeters, double remainingMeters) {
            this.kind = kind;
            this.stage = stage;
            this.turn = turn;
            this.distanceMeters = distanceMeters;
            this.remainingMeters = remainingMeters;
        }

        static Alert turn(String stage, Turn turn, double distanceMeters, double remainingMeters) {
            return new Alert(KIND_TURN, stage, turn, distanceMeters, remainingMeters);
        }

        static Alert offRoute(double remainingMeters) {
            return new Alert(KIND_OFF_ROUTE, null, null, 0d, remainingMeters);
        }

        static Alert backOnRoute(double remainingMeters) {
            return new Alert(KIND_BACK_ON_ROUTE, null, null, 0d, remainingMeters);
        }

        static Alert arrived(double remainingMeters) {
            return new Alert(KIND_ARRIVED, null, null, 0d, remainingMeters);
        }
    }

    /**
     * Per-route navigation state: off-route hysteresis, arrival latch, the
     * off-route cooldown and the highest stage already announced per maneuver.
     */
    static final class Session {
        final Route route;
        final String activityType;
        /** Written from the bridge thread, read on the location thread. */
        volatile boolean notificationsEnabled = true;
        volatile boolean voiceEnabled = true;

        private boolean offRoute;
        private boolean arrived;
        private boolean everOffRoute;
        private long lastOffRouteAtMs = 0L;
        private final Map<Integer, Integer> announcedStage = new HashMap<>();

        Session(Route route, String activityType) {
            this.route = route;
            this.activityType = activityType == null || activityType.trim().isEmpty()
                    ? "cycling"
                    : activityType.trim();
        }

        static Session fromPayload(JSONObject payload) {
            if (payload == null) return null;
            Route route = parseRoute(payload.optJSONArray("coordinates"), payload.optJSONArray("turns"));
            if (route == null) return null;

            Session session = new Session(route, payload.optString("activityType", "cycling"));
            session.notificationsEnabled = payload.optBoolean("notificationsEnabled", true);
            session.voiceEnabled = payload.optBoolean("voiceEnabled", true);
            return session;
        }

        /**
         * Consumes one fix and returns every alert it produced. The list is
         * empty for the vast majority of fixes, so the caller can post/speak
         * without any extra state machine.
         */
        List<Alert> onFix(double lat, double lng, long nowMs) {
            List<Alert> alerts = new ArrayList<>();
            Progress progress = project(route, lat, lng);
            if (progress == null) return alerts;

            boolean wasOff = offRoute;
            if (!wasOff && progress.distanceToRouteMeters > OFF_ROUTE_ENTER_METERS) {
                offRoute = true;
            } else if (wasOff && progress.distanceToRouteMeters <= OFF_ROUTE_EXIT_METERS) {
                offRoute = false;
            }

            if (!wasOff && offRoute) {
                boolean cooledDown =
                        !everOffRoute || nowMs - lastOffRouteAtMs >= OFF_ROUTE_COOLDOWN_MS;
                if (cooledDown) {
                    everOffRoute = true;
                    lastOffRouteAtMs = nowMs;
                    alerts.add(Alert.offRoute(progress.remainingMeters));
                }
            } else if (wasOff && !offRoute) {
                alerts.add(Alert.backOnRoute(progress.remainingMeters));
            }

            if (!arrived
                    && progress.progress > ARRIVAL_MIN_PROGRESS
                    && progress.distanceToFinishMeters <= ARRIVAL_RADIUS_METERS) {
                arrived = true;
                alerts.add(Alert.arrived(progress.remainingMeters));
            }

            // A turn alert while off the route would only confirm the wrong
            // road: the off-route ping speaks instead and the turn re-arms once
            // the rider is back on the line.
            if (!offRoute && progress.nextTurn != null) {
                int stage = stageFor(progress.distanceToNextTurnMeters, activityType);
                if (stage != STAGE_NONE) {
                    Integer previousBox = announcedStage.get(progress.nextTurnIndex);
                    int previous = previousBox == null ? STAGE_NONE : previousBox;
                    if (previous < stage) {
                        announcedStage.put(progress.nextTurnIndex, stage);
                        alerts.add(Alert.turn(
                                stage == STAGE_EXECUTE ? "execute" : "approach",
                                progress.nextTurn,
                                Math.max(0d, progress.distanceToNextTurnMeters),
                                progress.remainingMeters));
                    }
                }
            }

            return alerts;
        }
    }

    static Route parseRoute(JSONArray rawCoordinates, JSONArray rawTurns) {
        if (rawCoordinates == null) return null;

        List<double[]> points = new ArrayList<>();
        for (int index = 0; index < rawCoordinates.length(); index += 1) {
            JSONArray pair = rawCoordinates.optJSONArray(index);
            if (pair == null || pair.length() < 2) continue;
            double lat = pair.optDouble(0, Double.NaN);
            double lng = pair.optDouble(1, Double.NaN);
            if (!isValidCoordinate(lat, 90d) || !isValidCoordinate(lng, 180d)) continue;
            points.add(new double[]{lat, lng});
        }
        if (points.size() < 2) return null;

        List<Turn> turns = new ArrayList<>();
        if (rawTurns != null) {
            for (int index = 0; index < rawTurns.length(); index += 1) {
                JSONObject raw = rawTurns.optJSONObject(index);
                if (raw == null) continue;
                double along = raw.optDouble("alongMeters", Double.NaN);
                if (Double.isNaN(along) || Double.isInfinite(along)) continue;
                turns.add(new Turn(
                        along,
                        raw.optString("direction", "straight"),
                        raw.optString("instruction", null),
                        raw.optString("streetName", null)));
            }
            Collections.sort(turns, new Comparator<Turn>() {
                @Override
                public int compare(Turn first, Turn second) {
                    return Double.compare(first.alongMeters, second.alongMeters);
                }
            });
        }

        return new Route(points, turns);
    }

    /**
     * Projects the fix onto every segment of the polyline and keeps the closest
     * one. A local equirectangular projection is accurate enough at segment
     * scale and keeps the per-fix cost linear.
     */
    static Progress project(Route route, double lat, double lng) {
        if (route == null || route.points.size() < 2) return null;

        double metersPerLng = METERS_PER_DEGREE_LAT * Math.cos(Math.toRadians(lat));
        if (!(metersPerLng > 0d)) return null;

        double cumulative = 0d;
        double bestDistance = Double.MAX_VALUE;
        double bestAlong = 0d;

        for (int index = 1; index < route.points.size(); index += 1) {
            double[] from = route.points.get(index - 1);
            double[] to = route.points.get(index);

            double ax = (from[1] - lng) * metersPerLng;
            double ay = (from[0] - lat) * METERS_PER_DEGREE_LAT;
            double bx = (to[1] - lng) * metersPerLng;
            double by = (to[0] - lat) * METERS_PER_DEGREE_LAT;
            double dx = bx - ax;
            double dy = by - ay;
            double segmentSquared = dx * dx + dy * dy;
            double ratio = segmentSquared > 0d
                    ? Math.min(1d, Math.max(0d, -(ax * dx + ay * dy) / segmentSquared))
                    : 0d;
            double px = ax + dx * ratio;
            double py = ay + dy * ratio;
            double distance = Math.hypot(px, py);

            if (distance < bestDistance) {
                bestDistance = distance;
                bestAlong = cumulative + Math.sqrt(segmentSquared) * ratio;
            }
            cumulative += Math.sqrt(segmentSquared);
        }

        if (!(route.totalMeters > 0d)) return null;

        int nextTurnIndex = -1;
        for (int index = 0; index < route.turns.size(); index += 1) {
            if (route.turns.get(index).alongMeters > bestAlong + 0.5d) {
                nextTurnIndex = index;
                break;
            }
        }
        Turn nextTurn = nextTurnIndex < 0 ? null : route.turns.get(nextTurnIndex);

        double[] last = route.points.get(route.points.size() - 1);
        return new Progress(
                bestAlong,
                Math.max(0d, route.totalMeters - bestAlong),
                Math.min(1d, Math.max(0d, bestAlong / route.totalMeters)),
                bestDistance,
                haversine(lat, lng, last[0], last[1]),
                nextTurnIndex,
                nextTurn,
                nextTurn == null ? Double.NaN : Math.max(0d, nextTurn.alongMeters - bestAlong));
    }

    /** `approach` at the lead distance, `execute` right before the maneuver. */
    static int stageFor(double distanceMeters, String activityType) {
        if (Double.isNaN(distanceMeters) || distanceMeters < 0d) return STAGE_NONE;
        boolean cycling = !"run".equals(activityType)
                && !"walking".equals(activityType)
                && !"hike".equals(activityType);
        double approach = cycling ? CYCLING_APPROACH_METERS : ON_FOOT_APPROACH_METERS;
        double execute = cycling ? CYCLING_EXECUTE_METERS : ON_FOOT_EXECUTE_METERS;
        if (distanceMeters <= execute) return STAGE_EXECUTE;
        if (distanceMeters <= approach) return STAGE_APPROACH;
        return STAGE_NONE;
    }

    /**
     * Watch-sized card text: `↱ 150m • Belok Kanan` over
     * `Jl. Cibeureum • Sisa 6.4 km`.
     */
    static String[] cardText(Alert alert) {
        if (alert == null) return null;
        String remaining = "Sisa " + formatDistance(alert.remainingMeters);

        switch (alert.kind) {
            case Alert.KIND_TURN: {
                String title = arrow(alert.turn.direction)
                        + " " + formatTriggerDistance(alert.distanceMeters)
                        + BULLET + label(alert.turn.direction);
                String body = alert.turn.streetName == null
                        ? remaining
                        : alert.turn.streetName + BULLET + remaining;
                return new String[]{title, body};
            }
            case Alert.KIND_OFF_ROUTE:
                return new String[]{WARNING + " Keluar Jalur", "Kembali ke rute" + BULLET + remaining};
            case Alert.KIND_BACK_ON_ROUTE:
                return new String[]{CHECK + " Kembali ke Rute", remaining};
            case Alert.KIND_ARRIVED:
                return new String[]{CHECK + " Tiba di Tujuan", "Rute selesai" + BULLET + remaining};
            default:
                return null;
        }
    }

    /** The spoken Indonesian cue for one alert. */
    static String spokenText(Alert alert) {
        if (alert == null) return null;

        switch (alert.kind) {
            case Alert.KIND_TURN: {
                String direction = speech(alert.turn.direction);
                String street = alert.turn.streetName == null ? "" : " ke " + alert.turn.streetName;
                if ("execute".equals(alert.stage)) return "Sekarang " + direction + street;
                long rounded = Math.max(10L, Math.round(alert.distanceMeters / 10d) * 10L);
                return "Dalam " + rounded + " meter, " + direction + street;
            }
            case Alert.KIND_OFF_ROUTE:
                return "Anda keluar jalur";
            case Alert.KIND_BACK_ON_ROUTE:
                return "Kembali ke jalur";
            case Alert.KIND_ARRIVED:
                return "Tiba di garis finis";
            default:
                return null;
        }
    }

    /** `150m` — no space so the whole maneuver fits a watch face. */
    static String formatTriggerDistance(double meters) {
        if (Double.isNaN(meters) || Double.isInfinite(meters)) return "--";
        return Math.max(0L, Math.round(meters)) + "m";
    }

    /** `6.4 km` above a kilometre, `850 m` below it. */
    static String formatDistance(double meters) {
        if (Double.isNaN(meters) || Double.isInfinite(meters)) return "--";
        if (meters >= 1000d) {
            return String.format(Locale.US, "%.1f", meters / 1000d) + " km";
        }
        return Math.max(0L, Math.round(meters)) + " m";
    }

    static String arrow(String direction) {
        if ("left".equals(direction)) return ARROW_LEFT;
        if ("slight-left".equals(direction)) return ARROW_SLIGHT_LEFT;
        if ("right".equals(direction)) return ARROW_RIGHT;
        if ("slight-right".equals(direction)) return ARROW_SLIGHT_RIGHT;
        if ("uturn".equals(direction)) return ARROW_UTURN;
        if ("arrive".equals(direction)) return CHECK;
        return ARROW_STRAIGHT;
    }

    static String label(String direction) {
        if ("left".equals(direction)) return "Belok Kiri";
        if ("slight-left".equals(direction)) return "Agak ke Kiri";
        if ("right".equals(direction)) return "Belok Kanan";
        if ("slight-right".equals(direction)) return "Agak ke Kanan";
        if ("uturn".equals(direction)) return "Putar Balik";
        if ("arrive".equals(direction)) return "Tiba di Tujuan";
        return "Lurus";
    }

    /** Lower-case phrase the Indonesian TTS voice reads naturally. */
    static String speech(String direction) {
        if ("left".equals(direction)) return "belok kiri";
        if ("slight-left".equals(direction)) return "agak ke kiri";
        if ("right".equals(direction)) return "belok kanan";
        if ("slight-right".equals(direction)) return "agak ke kanan";
        if ("uturn".equals(direction)) return "putar balik";
        if ("arrive".equals(direction)) return "tiba di tujuan";
        return "lurus terus";
    }

    private static boolean isValidCoordinate(double value, double limit) {
        return !Double.isNaN(value) && !Double.isInfinite(value) && Math.abs(value) <= limit;
    }

    private static double haversine(double lat1, double lng1, double lat2, double lng2) {
        double dLat = Math.toRadians(lat2 - lat1);
        double dLng = Math.toRadians(lng2 - lng1);
        double a = Math.sin(dLat / 2d) * Math.sin(dLat / 2d)
                + Math.cos(Math.toRadians(lat1)) * Math.cos(Math.toRadians(lat2))
                * Math.sin(dLng / 2d) * Math.sin(dLng / 2d);
        return 2d * EARTH_RADIUS_METERS * Math.asin(Math.min(1d, Math.sqrt(a)));
    }

    private static double haversine(double[] from, double[] to) {
        return haversine(from[0], from[1], to[0], to[1]);
    }
}
