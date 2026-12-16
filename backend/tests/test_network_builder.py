"""Unit and headless SUMO integration tests for the Network Builder (Phase 1)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import traci
import traci.main

from app.config import settings
from app.network_builder.compiler import CompileError, compile_network
from app.network_builder.scenario import UserNetworkScenario
from app.network_builder.schema import NetworkProject, validate_network
from app.network_builder.store import EXAMPLES_DIR, NetworkStore
from app.scenarios.registry import registry

DEMO_JSON = EXAMPLES_DIR / "demo_corridor" / "network.json"


def _minimal_valid_dict() -> dict:
    return {
        "schema_version": 1,
        "id": "simple_test",
        "name": "Simple Test",
        "junctions": [
            {"id": "A", "x": -100, "y": 0, "type": "priority", "label": "West"},
            {"id": "B", "x": 100, "y": 0, "type": "priority", "label": "East"},
        ],
        "roads": [
            {"id": "A_B", "from": "A", "to": "B", "lanes": 2, "lanes_back": 2, "speed_kmh": 50},
        ],
        "demand": {
            "vehicle_mix": {"car": 0.8, "van": 0.2},
            "flows": [
                {"id": "A_to_B", "from": "A", "to": "B", "vehs_per_hour": 300},
            ],
        },
    }


class TestNetworkSchemaValidation(unittest.TestCase):
    def test_minimal_valid_network(self):
        project = NetworkProject.model_validate(_minimal_valid_dict())
        issues = validate_network(project)
        self.assertEqual(issues, [])

    def test_unknown_junction_in_road(self):
        data = _minimal_valid_dict()
        data["roads"][0]["to"] = "MISSING"
        issues = validate_network(NetworkProject.model_validate(data))
        codes = {i.code for i in issues}
        self.assertIn("unknown_junction", codes)

    def test_duplicate_junction_id(self):
        data = _minimal_valid_dict()
        data["junctions"].append({"id": "A", "x": 0, "y": 50, "type": "priority"})
        issues = validate_network(NetworkProject.model_validate(data))
        self.assertTrue(any(i.code == "duplicate_id" for i in issues))

    def test_signal_on_non_traffic_light_junction(self):
        data = _minimal_valid_dict()
        data["signals"] = [
            {"junction": "A", "phases": [{"approaches": ["A_B"], "green_s": 20}]}
        ]
        issues = validate_network(NetworkProject.model_validate(data))
        self.assertTrue(any(i.code == "signal_on_non_tl" for i in issues))

    def test_invalid_vehicle_mix_sum(self):
        data = _minimal_valid_dict()
        data["demand"]["vehicle_mix"] = {"car": 0.5, "van": 0.2}
        issues = validate_network(NetworkProject.model_validate(data))
        self.assertTrue(any(i.code == "invalid_mix_sum" for i in issues))

    def test_obstacle_out_of_bounds(self):
        data = _minimal_valid_dict()
        data["obstacles"] = [
            {
                "id": "obs1",
                "kind": "blockage",
                "road": "A_B",
                "direction": "forward",
                "lane": 0,
                "position_m": 195,
                "length_m": 10,
            }
        ]
        issues = validate_network(NetworkProject.model_validate(data))
        self.assertTrue(any(i.code == "obstacle_out_of_bounds" for i in issues))

    def test_unreachable_flow_detected_after_netconvert(self):
        data = {
            "schema_version": 1,
            "id": "oneway_test",
            "name": "One-way Disconnected",
            "junctions": [
                {"id": "A", "x": -100, "y": 0, "type": "priority"},
                {"id": "M", "x": 0, "y": 0, "type": "priority"},
                {"id": "B", "x": 100, "y": 0, "type": "priority"},
            ],
            "roads": [
                {"id": "A_M", "from": "A", "to": "M", "lanes": 1, "lanes_back": 0},
                # M_B goes from B -> M (opposite direction), so A cannot reach B
                {"id": "B_M", "from": "B", "to": "M", "lanes": 1, "lanes_back": 1},
            ],
            "demand": {
                "vehicle_mix": {"car": 1.0},
                "flows": [
                    {"id": "A_to_B", "from": "A", "to": "B", "vehs_per_hour": 100},
                ],
            },
        }
        project = NetworkProject.model_validate(data)
        with tempfile.TemporaryDirectory() as tmp:
            # Make M->B unreachable by setting B_M to one-way B->M and A->M one-way A->M,
            # while B has lanes_back=1? Wait: if lanes_back=1 then M->B IS reachable!
            # Instead, disconnect via two separate components:
            data["junctions"].append({"id": "C", "x": 200, "y": 0, "type": "priority"})
            data["roads"] = [
                {"id": "A_M", "from": "A", "to": "M", "lanes": 1, "lanes_back": 1},
                {"id": "B_C", "from": "B", "to": "C", "lanes": 1, "lanes_back": 1},
            ]
            project = NetworkProject.model_validate(data)
            with self.assertRaises(CompileError) as ctx:
                compile_network(project, Path(tmp))
            self.assertTrue(any(i.code == "unreachable_flow" for i in ctx.exception.issues))


class TestCompilerAndStore(unittest.TestCase):
    def test_compile_demo_corridor_and_cache(self):
        raw = json.loads(DEMO_JSON.read_text(encoding="utf-8"))
        project = NetworkProject.model_validate(raw)
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            res1 = compile_network(project, bdir)
            self.assertFalse(res1.from_cache)
            self.assertTrue(res1.net_file.is_file())
            self.assertTrue(res1.route_file.is_file())
            self.assertTrue(res1.sumocfg_file.is_file())
            self.assertIsNotNone(res1.tll_file)
            self.assertTrue(res1.tll_file.is_file())
            self.assertEqual(len(res1.flow_routes), 6)

            # Second compile with identical content hits cache
            res2 = compile_network(project, bdir)
            self.assertTrue(res2.from_cache)
            self.assertEqual(res1.content_hash, res2.content_hash)

    def test_bend_radius_median_and_uturn_compile(self):
        data = _minimal_valid_dict()
        data["id"] = "curved_uturn"
        data["roads"][0]["points"] = [[0, 60, 25]]
        data["roads"][0]["median_width_m"] = 4.0
        data["roads"][0]["uturns"] = [
            {"id": "ut1", "direction": "forward", "lanes": 1, "position_m": 100}
        ]
        project = NetworkProject.model_validate(data)
        self.assertEqual(validate_network(project), [])

        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            res = compile_network(project, bdir)
            self.assertTrue(res.net_file.is_file())
            con_file = bdir / "curved_uturn.con.xml"
            self.assertTrue(con_file.is_file())
            con_xml = con_file.read_text(encoding="utf-8")
            # Forward inner lane (1) connects to backward inner lane (1) at 50% of road speed (50 km/h -> 6.94 m/s)
            self.assertIn('from="A_B_f_0" to="A_B_b_1" fromLane="1" toLane="1" speed="6.94"', con_xml)

    def test_driving_style_profiles_compile(self):
        for style, expected_token in (
            ("very_disciplined", 'tau="1.4"'),
            ("chaotic", 'laneChangeModel="SL2015"'),
        ):
            data = _minimal_valid_dict()
            data["id"] = f"style_{style}"
            data["settings"] = {"drive_side": "left", "default_speed_kmh": 50, "lane_width_m": 3.2, "driving_style": style}
            project = NetworkProject.model_validate(data)
            self.assertEqual(validate_network(project), [])
            with tempfile.TemporaryDirectory() as tmp:
                res = compile_network(project, Path(tmp))
                rou_xml = res.route_file.read_text(encoding="utf-8")
                self.assertIn(expected_token, rou_xml)

    def test_uturn_validation_rejects_oneway_and_excess_lanes(self):
        data = _minimal_valid_dict()
        data["roads"][0]["lanes_back"] = 0
        data["roads"][0]["uturns"] = [{"id": "ut1", "direction": "forward", "lanes": 1}]
        issues = validate_network(NetworkProject.model_validate(data))
        self.assertTrue(any(i.code == "uturn_requires_bidirectional" for i in issues))

        data2 = _minimal_valid_dict()
        data2["roads"][0]["uturns"] = [{"id": "ut1", "direction": "both", "lanes": 3}]
        issues2 = validate_network(NetworkProject.model_validate(data2))
        self.assertTrue(any(i.code == "uturn_too_many_lanes" for i in issues2))

    def test_store_crud_and_registry_discovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = NetworkStore(user_dir=Path(tmp))
            records = store.list_records()
            self.assertTrue(any(r.id == "demo_corridor" and r.read_only for r in records))

            saved = store.save_and_compile("unit_test_road", _minimal_valid_dict())
            self.assertEqual(saved.project.id, "unit_test_road")
            self.assertEqual(saved.scenario.id, "net_unit_test_road")
            self.assertIsNotNone(store.get_project("unit_test_road"))

            val_ok = store.validate_payload(_minimal_valid_dict(), run_netconvert=True)
            self.assertTrue(val_ok["valid"])

            self.assertTrue(store.delete_network("unit_test_road"))
            self.assertIsNone(store.get_project("unit_test_road"))

        # Registry includes demo_corridor under "My Networks"
        self.assertTrue(registry.contains("net_demo_corridor"))
        groups = registry.list_groups()
        my_nets = next((g for g in groups if g.id == "my_networks"), None)
        self.assertIsNotNone(my_nets)
        self.assertTrue(any(s.id == "net_demo_corridor" for s in my_nets.scenarios))


class TestHeadlessSumoSmoke(unittest.TestCase):
    def test_demo_corridor_runs_in_sumo(self):
        with tempfile.TemporaryDirectory() as tmp:
            scenario = UserNetworkScenario(DEMO_JSON, build_dir=Path(tmp) / "build")
            scenario.reload_settings()
            net_info = scenario.get_network_info()

            self.assertIsNotNone(net_info.geometry)
            self.assertGreater(len(net_info.geometry.lanes), 10)
            self.assertGreater(len(net_info.geometry.signal_heads), 0)

            cmd = [
                settings.SUMO_BINARY,
                "-c",
                scenario.sumocfg_file,
                "--step-length",
                str(settings.STEP_LENGTH),
                "--start",
                "--quit-on-end",
                "--no-step-log",
                "true",
                "--no-warnings",
                "true",
            ]
            traci.start(cmd, stdout=subprocess.DEVNULL)
            try:
                scenario.reset_state()
                for _ in range(150):  # 15s at 10Hz
                    traci.simulationStep()
                    scenario.on_step()

                veh_ids = traci.vehicle.getIDList()
                self.assertGreater(len(veh_ids), 0, "Expected vehicles to spawn in demo_corridor")
                self.assertIn("obs_breakdown_west", veh_ids, "Expected blockage obstacle vehicle on lane")

                tl_data = scenario.get_traffic_light_data()
                self.assertIsNotNone(tl_data)
                self.assertTrue(tl_data.signal_groups and len(tl_data.signal_groups) >= 6)

                jm = scenario.get_junction_metrics()
                self.assertIsNotNone(jm)
                self.assertEqual(len(jm.od), 6)
            finally:
                try:
                    traci.close(wait=False)
                except Exception:
                    pass
                if hasattr(traci.main, "_connections"):
                    traci.main._connections.pop("default", None)
                    traci.main._connections.pop("", None)

    def test_uturn_vehicles_actually_make_uturn_in_sumo(self):
        data = _minimal_valid_dict()
        data["id"] = "uturn_live"
        data["title"] = "U-Turn & Landmark Study"
        data["landmarks"] = [
            {"id": "lm1", "text": "Tech Park", "x": 0, "y": 45, "width_m": 80, "height_m": 30, "color": "#334155"}
        ]
        data["roads"][0]["uturns"] = [
            {"id": "ut1", "direction": "forward", "lanes": 1, "position_m": 100}
        ]
        data["demand"]["flows"].append(
            {"id": "A_uturn_A", "from": "A", "to": "A", "vehs_per_hour": 360}
        )
        with tempfile.TemporaryDirectory() as tmp:
            net_json = Path(tmp) / "network.json"
            net_json.write_text(json.dumps(data), encoding="utf-8")
            scenario = UserNetworkScenario(net_json, build_dir=Path(tmp) / "build")
            scenario.reload_settings()
            net_info = scenario.get_network_info()
            self.assertEqual(net_info.geometry.title, "U-Turn & Landmark Study")
            self.assertEqual(len(net_info.geometry.landmarks), 1)

            cmd = [
                settings.SUMO_BINARY,
                "-c",
                scenario.sumocfg_file,
                "--step-length",
                str(settings.STEP_LENGTH),
                "--start",
                "--quit-on-end",
                "--no-step-log",
                "true",
                "--no-warnings",
                "true",
            ]
            traci.start(cmd, stdout=subprocess.DEVNULL)
            try:
                scenario.reset_state()
                saw_uturn_return = False
                for _ in range(400):  # 40s
                    traci.simulationStep()
                    scenario.on_step()
                    for vid in traci.vehicle.getIDList():
                        if vid.startswith("A_uturn_A") and traci.vehicle.getRoadID(vid) == "A_B_b_1":
                            saw_uturn_return = True
                self.assertTrue(saw_uturn_return, "Expected O-D U-turn flow vehicles to cross onto return edge A_B_b_1")
            finally:
                try:
                    traci.close(wait=False)
                except Exception:
                    pass
                if hasattr(traci.main, "_connections"):
                    traci.main._connections.pop("default", None)
                    traci.main._connections.pop("", None)

    def test_signal_controllers_and_free_left_compile_and_run(self):
        demo_path = Path(__file__).resolve().parents[1] / "app" / "network_builder" / "examples" / "demo_corridor" / "network.json"
        base_data = json.loads(demo_path.read_text(encoding="utf-8"))

        # 1. Actuated controller with free-left & min/max bounds compiles and runs in SUMO
        act_data = json.loads(json.dumps(base_data))
        act_data["id"] = "sig_actuated_test"
        act_data["signals"] = [
            {
                "junction": "J1",
                "controller": "actuated",
                "amber_s": 3,
                "all_red_s": 2,
                "offset_s": 5,
                "max_gap_s": 2.5,
                "free_turn_approaches": ["W_J1"],
                "phases": [
                    {"approaches": ["W_J1", "J1_J2"], "green_s": 25, "min_s": 10, "max_s": 45},
                    {"approaches": ["N1_J1", "S1_J1"], "green_s": 20, "min_s": 8, "max_s": 35},
                ],
            }
        ]
        with tempfile.TemporaryDirectory() as tmp:
            net_json = Path(tmp) / "network.json"
            net_json.write_text(json.dumps(act_data), encoding="utf-8")
            scenario = UserNetworkScenario(net_json, build_dir=Path(tmp) / "build")
            scenario.reload_settings()
            tll_xml = (Path(tmp) / "build" / "sig_actuated_test.tll.xml").read_text(encoding="utf-8")
            self.assertIn('type="actuated"', tll_xml)
            self.assertIn('offset="5"', tll_xml)
            self.assertIn('<param key="max-gap" value="2.5"/>', tll_xml)
            self.assertIn('minDur="10" maxDur="45"', tll_xml)
            # Free-left on R_W_J1 means all-red phase still has at least one 'g'
            self.assertRegex(tll_xml, r'duration="2" state="[^"]*g[^"]*"')

            cmd = [
                settings.SUMO_BINARY,
                "-c",
                scenario.sumocfg_file,
                "--step-length",
                str(settings.STEP_LENGTH),
                "--start",
                "--quit-on-end",
                "--no-step-log",
                "true",
                "--no-warnings",
                "true",
            ]
            traci.start(cmd, stdout=subprocess.DEVNULL)
            try:
                scenario.reset_state()
                for _ in range(50):
                    traci.simulationStep()
                    scenario.on_step()
                tl_state = scenario.get_traffic_light_data()
                self.assertIsNotNone(tl_state)
                self.assertTrue(len(tl_state.signal_groups) >= 3)
            finally:
                try:
                    traci.close(wait=False)
                except Exception:
                    pass
                if hasattr(traci.main, "_connections"):
                    traci.main._connections.pop("default", None)
                    traci.main._connections.pop("", None)

        # 2. Delay-based and Auto modes compile cleanly
        for ctrl, expect_tll in (("delay_based", True), ("auto", False)):
            d = json.loads(json.dumps(base_data))
            d["id"] = f"sig_{ctrl}_test"
            d["signals"] = [
                {
                    "junction": "J1",
                    "controller": ctrl,
                    "amber_s": 3,
                    "all_red_s": 1,
                    "offset_s": 0,
                    "phases": [] if ctrl == "auto" else [{"approaches": ["W_J1", "J1_J2"], "green_s": 25}, {"approaches": ["N1_J1", "S1_J1"], "green_s": 20}],
                }
            ]
            project = NetworkProject.model_validate(d)
            self.assertEqual(validate_network(project), [])
            with tempfile.TemporaryDirectory() as tmp:
                res = compile_network(project, Path(tmp))
                if expect_tll:
                    self.assertIsNotNone(res.tll_file)
                    self.assertIn(f'type="{ctrl}"', res.tll_file.read_text(encoding="utf-8"))
                else:
                    self.assertIsNone(res.tll_file)

    def test_brts_bus_only_lane_and_transit_stops_in_sumo(self):
        data = _minimal_valid_dict()
        data["id"] = "brts_corridor"
        data["settings"] = {
            "drive_side": "left",
            "default_speed_kmh": 50,
            "lane_width_m": 3.2,
            "bus_stop_prob_pct": 100.0,
            "auto_stop_prob_pct": 100.0,
            "bus_stop_duration_s": 6.0,
            "auto_stop_duration_s": 4.0,
        }
        data["roads"][0]["lanes"] = 3
        data["roads"][0]["bus_only_lanes_forward"] = [2]
        data["demand"]["vehicle_mix"] = {"bus": 0.5, "auto_rickshaw": 0.5}
        data["demand"]["flows"] = [
            {"id": "A_to_B", "from": "A", "to": "B", "vehs_per_hour": 600},
        ]
        data["stops"] = [
            {"id": "stop_kerb", "road": "A_B", "direction": "forward", "lane": 0, "position_m": 90, "length_m": 14, "name": "Kerb Stop"},
            {"id": "stop_brts", "road": "A_B", "direction": "forward", "lane": 2, "position_m": 120, "length_m": 14, "name": "BRTS Station"},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            net_json = Path(tmp) / "network.json"
            net_json.write_text(json.dumps(data), encoding="utf-8")
            scenario = UserNetworkScenario(net_json, build_dir=Path(tmp) / "build")
            scenario.reload_settings()

            # Verify BRTS lane metadata and bus stop markers
            net_info = scenario.get_network_info()
            bus_only_lanes = [ln for ln in net_info.geometry.lanes if ln.bus_only]
            self.assertEqual(len(bus_only_lanes), 1)
            self.assertEqual(bus_only_lanes[0].id, "A_B_f_2")
            self.assertEqual(len(net_info.geometry.bus_stops), 2)

            # Verify compiled SUMO files
            stops_xml = (Path(tmp) / "build" / "brts_corridor.stops.xml").read_text(encoding="utf-8")
            self.assertIn('<busStop id="stop_kerb" lane="A_B_f_0"', stops_xml)
            self.assertIn('<busStop id="stop_brts" lane="A_B_f_2"', stops_xml)

            cmd = [
                settings.SUMO_BINARY,
                "-c",
                scenario.sumocfg_file,
                "--step-length",
                str(settings.STEP_LENGTH),
                "--start",
                "--quit-on-end",
                "--no-step-log",
                "true",
                "--no-warnings",
                "true",
            ]
            traci.start(cmd, stdout=subprocess.DEVNULL)
            try:
                scenario.reset_state()
                saw_stopped_bus_or_auto = False
                saw_bus = False
                for _ in range(400):  # 40s
                    traci.simulationStep()
                    scenario.on_step()
                    for vid in traci.vehicle.getIDList():
                        if traci.vehicle.getTypeID(vid) == "bus":
                            saw_bus = True
                            self.assertEqual(
                                traci.vehicle.getLaneID(vid),
                                "A_B_f_2",
                                "Expected buses to stay strictly in the BRTS bus-only lane A_B_f_2",
                            )
                        if traci.vehicle.isStopped(vid):
                            saw_stopped_bus_or_auto = True
                self.assertTrue(saw_bus, "Expected at least one bus to spawn in BRTS lane")
                self.assertTrue(saw_stopped_bus_or_auto, "Expected buses/autos to stop at configured <busStop>s in SUMO")
                jm = scenario.get_junction_metrics()
                self.assertIsNotNone(jm)
                self.assertGreater(jm.total_persons_moved, 0)
                self.assertEqual(jm.od[0].persons_moved, jm.total_persons_moved)
                self.assertGreater(jm.od[0].persons_per_hour, 0)
            finally:
                try:
                    traci.close(wait=False)
                except Exception:
                    pass
                if hasattr(traci.main, "_connections"):
                    traci.main._connections.pop("default", None)
                    traci.main._connections.pop("", None)

    def test_absolute_vehicle_counts_emit_independent_flows(self):
        data = _minimal_valid_dict()
        data["id"] = "abs_counts"
        data["demand"] = {
            "vehicle_counts": {"car": 500, "bus": 60, "motorcycle": 300},
            "flows": [
                {"id": "A_to_B", "from": "A", "to": "B", "vehs_per_hour": 860},
                {
                    "id": "B_to_A",
                    "from": "B",
                    "to": "A",
                    "vehs_per_hour": 240,
                    "vehicle_counts": {"car": 200, "bus": 40},
                },
            ],
        }
        project = NetworkProject.model_validate(data)
        self.assertEqual(validate_network(project), [])
        with tempfile.TemporaryDirectory() as tmp:
            res = compile_network(project, Path(tmp))
            rou_xml = res.route_file.read_text(encoding="utf-8")
            self.assertIn('id="A_to_B__car" route="r_A_to_B" type="car"', rou_xml)
            self.assertIn('vehsPerHour="500"', rou_xml)
            self.assertIn('id="A_to_B__bus" route="r_A_to_B" type="bus"', rou_xml)
            self.assertIn('vehsPerHour="60" departLane="0"', rou_xml)
            self.assertIn('id="B_to_A__car" route="r_B_to_A" type="car"', rou_xml)
            self.assertIn('vehsPerHour="200" departLane="best"', rou_xml)
            self.assertIn('id="B_to_A__bus" route="r_B_to_A" type="bus"', rou_xml)
            self.assertIn('vehsPerHour="40" departLane="0"', rou_xml)

    def test_midblock_pedestrian_zebra_crossing_in_sumo(self):
        data = _minimal_valid_dict()
        data["id"] = "zebra_crossing_test"
        data["roads"][0]["crossings"] = [
            {
                "id": "cx1",
                "position_m": 100,
                "width_m": 4.5,
                "vehicle_green_s": 5,
                "ped_green_s": 10,
                "amber_s": 2,
                "offset_s": 0,
                "name": "School Zebra",
            }
        ]
        with tempfile.TemporaryDirectory() as tmp:
            net_json = Path(tmp) / "network.json"
            net_json.write_text(json.dumps(data), encoding="utf-8")
            scenario = UserNetworkScenario(net_json, build_dir=Path(tmp) / "build")
            scenario.reload_settings()

            net_info = scenario.get_network_info()
            self.assertEqual(len(net_info.geometry.crossings), 1)
            self.assertEqual(net_info.geometry.crossings[0].tl_id, "px_A_B_cx1")
            self.assertTrue(len(net_info.geometry.signal_heads) >= 2)

            tll_xml = (Path(tmp) / "build" / "zebra_crossing_test.tll.xml").read_text(encoding="utf-8")
            self.assertIn('id="px_A_B_cx1" type="static"', tll_xml)
            self.assertIn('duration="5" state="GGGG"', tll_xml)
            self.assertIn('duration="2" state="yyyy"', tll_xml)
            self.assertIn('duration="10" state="rrrr"', tll_xml)

            cmd = [
                settings.SUMO_BINARY,
                "-c",
                scenario.sumocfg_file,
                "--step-length",
                str(settings.STEP_LENGTH),
                "--start",
                "--quit-on-end",
                "--no-step-log",
                "true",
                "--no-warnings",
                "true",
            ]
            traci.start(cmd, stdout=subprocess.DEVNULL)
            try:
                scenario.reset_state()
                saw_red_phase = False
                for _ in range(120):  # 12s -> crosses into the red ped phase after 7s
                    traci.simulationStep()
                    scenario.on_step()
                    tl = scenario.get_traffic_light_data()
                    if tl and tl.signal_groups and all(g.state == "red" for g in tl.signal_groups):
                        saw_red_phase = True
                self.assertTrue(saw_red_phase, "Expected zebra crossing signal to enter all-red pedestrian walk phase")
            finally:
                try:
                    traci.close(wait=False)
                except Exception:
                    pass
                if hasattr(traci.main, "_connections"):
                    traci.main._connections.pop("default", None)
                    traci.main._connections.pop("", None)


if __name__ == "__main__":
    unittest.main()
