#!/usr/bin/env python3
"""Builds the "Health Dashboard Sync" Apple Shortcut for this project's owner.

It reads daily totals for the types below from Apple Health and posts them to
the owner's own Supabase receiver. It contains no token: iOS asks the owner to
paste one when they add the Shortcut.

    build_shortcut.py OUT.shortcut            build and sign (needs a Mac)
    build_shortcut.py OUT.shortcut --no-sign  build only
"""
import plistlib
import subprocess
import sys
import uuid

URL = "https://tgdvnlifhrzsntlrndnt.supabase.co/functions/v1/ingest/shortcut"
TYPES = ["Steps", "Walking + Running Distance", "Active Calories", "Respiratory Rate", "Oxygen Saturation",
         "Body Temperature", "Weight", "VO2 Max", "Body Fat Percentage", "Lean Body Mass"]
DAYS = 4


def uid():
    return str(uuid.uuid4()).upper()


def act(name, params):
    return {"WFWorkflowActionIdentifier": "is.workflow.actions." + name, "WFWorkflowActionParameters": params}


def ref(action, name):
    return {"OutputUUID": action["WFWorkflowActionParameters"]["UUID"], "Type": "ActionOutput", "OutputName": name}


def attach(value):
    return {"Value": value, "WFSerializationType": "WFTextTokenAttachment"}


def text(*parts):
    string, ranges = "", {}
    for part in parts:
        if isinstance(part, dict):
            ranges["{%d, 1}" % len(string)] = part
            string += "\ufffc"
        else:
            string += part
    return {"Value": {"string": string, "attachmentsByRange": ranges}, "WFSerializationType": "WFTextTokenString"}


def fields(d):
    items = [{"WFItemType": 0, "WFKey": text(k), "WFValue": v} for k, v in d.items()]
    return {"Value": {"WFDictionaryFieldValueItems": items}, "WFSerializationType": "WFDictionaryFieldValue"}


def row(op, prop, values):
    return {"Bounded": True, "Operator": op, "Property": prop, "Removable": False, "Values": values}


def block(label):
    """One Find (grouped by day, so Health's own deduplicated totals) and one line per day."""
    find = act("filter.health.quantity", {
        "UUID": uid(),
        "WFContentItemFilter": {"Value": {
            "WFActionParameterFilterPrefix": 1, "WFContentPredicateBoundedDate": False,
            "WFActionParameterFilterTemplates": [
                row(4, "Type", {"Enumeration": {"Value": label, "WFSerializationType": "WFStringSubstitutableState"}}),
                row(1001, "Start Date", {"Number": DAYS, "Unit": 16})]},
            "WFSerializationType": "WFContentPredicateTableTemplate"},
        "WFContentItemSortProperty": "Start Date", "WFContentItemSortOrder": "Oldest First",
        "WFContentItemLimitEnabled": False, "WFHKSampleFilteringGroupBy": "Day",
        "WFHKSampleFilteringFillMissing": False})
    group = uid()
    item = attach({"Type": "Variable", "VariableName": "Repeat Item"})
    samples = dict(ref(find, "Health Samples"), Aggrandizements=[
        {"CoercionItemClass": "WFHKSampleContentItem", "Type": "WFCoercionVariableAggrandizement"}])
    begin = act("repeat.each", {"GroupingIdentifier": group, "WFControlFlowMode": 0, "WFInput": attach(samples)})
    start, value, unit = [act("properties.health.quantity", {
        "UUID": uid(), "WFContentItemPropertyName": n, "WFInput": item}) for n in ("Start Date", "Value", "Unit")]
    day = act("format.date", {
        "UUID": uid(), "WFDate": text(ref(start, "Start Date")), "WFDateFormatStyle": "Custom",
        "WFDateFormat": "yyyy-MM-dd HH:mm:ss Z", "WFTimeFormatStyle": "Short"})
    line = act("gettext", {"UUID": uid(), "WFTextActionText": text(
        label, "\t", ref(day, "Formatted Date"), "\t", ref(value, "Value"), "\t", ref(unit, "Unit"))})
    end = act("repeat.each", {"GroupingIdentifier": group, "WFControlFlowMode": 2, "UUID": uid()})
    join = act("text.combine", {
        "UUID": uid(), "WFTextSeparator": "New Lines", "text": attach(ref(end, "Repeat Results"))})
    return [find, begin, start, day, value, unit, line, end, join], ref(join, "Combined Text")


def build():
    token = act("gettext", {"UUID": uid(), "WFTextActionText": ""})
    actions, parts = [token], ["v1\n"]
    for label in TYPES:
        acts, out = block(label)
        actions += acts
        parts += [out, "\n"]
    body = act("gettext", {"UUID": uid(), "WFTextActionText": text(*parts)})
    post = act("downloadurl", {
        "UUID": uid(), "WFURL": URL, "WFHTTPMethod": "POST", "ShowHeaders": True,
        "WFHTTPHeaders": fields({"Authorization": text("Bearer ", ref(token, "Text"))}),
        "WFHTTPBodyType": "JSON", "WFJSONValues": fields({"text": text(ref(body, "Text"))})})
    return {
        "WFWorkflowActions": actions + [body, post],
        "WFWorkflowClientVersion": "3100.0.4.2", "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900", "WFWorkflowTypes": [], "WFQuickActionSurfaces": [],
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4292093695, "WFWorkflowIconGlyphNumber": 59843},
        "WFWorkflowImportQuestions": [{
            "ActionIndex": 0, "Category": "Parameter", "ParameterKey": "WFTextActionText", "DefaultValue": "",
            "Text": "Paste the Shortcut token from your dashboard (Sync, Phone setup)"}],
        "WFWorkflowHasOutputFallback": False, "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowInputContentItemClasses": [], "WFWorkflowOutputContentItemClasses": []}


def main():
    out = sys.argv[1]
    sign = "--no-sign" not in sys.argv
    raw = out.removesuffix(".shortcut") + ".unsigned.shortcut" if sign else out  # Apple's tool only opens names ending in .shortcut
    with open(raw, "wb") as f:
        plistlib.dump(build(), f, fmt=plistlib.FMT_BINARY)
    if sign:
        subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input", raw, "--output", out], check=True)


if __name__ == "__main__":
    main()
