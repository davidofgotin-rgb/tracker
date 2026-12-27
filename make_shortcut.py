#!/usr/bin/env python3
"""Makes "Tracker screen time", the iPhone shortcut that sends daily app totals to the life tracker sheet.

It reads the last DAYS finished days with Apple's own action "Get App & Website Activity" (iOS 26 or later) and
sends one POST to the tracker's Apps Script: for each day the app or website name and the minutes, nothing else.
The setup code is asked for when the shortcut is added on the phone. It is never in this file.
Usage: python3 make_shortcut.py out.shortcut   then on a Mac: shortcuts sign --mode anyone --input out.shortcut --output signed.shortcut
"""
import plistlib, sys, uuid
DAYS = 21
NAME = 'Tracker screen time'
OBJ = '\ufffc'
ids = {}
def uid(n): return ids.setdefault(n, str(uuid.uuid5(uuid.NAMESPACE_URL, 'life-tracker/' + n)).upper())
def out(n, label): return {'Type': 'ActionOutput', 'OutputUUID': uid(n), 'OutputName': label}
def var(n, *ag): return {'Type': 'Variable', 'VariableName': n, **({'Aggrandizements': list(ag)} if ag else {})}
def prop(p): return {'Type': 'WFPropertyVariableAggrandizement', 'PropertyName': p, 'PropertyUserInfo': {'WFLinkEntityContentPropertyUserInfoPropertyIdentifier': p}}
MIN = {'Type': 'WFUnitVariableAggrandizement', 'WFMeasurementUnitType': 'Duration', 'WFUnitSymbol': 'min'}
def att(v): return {'WFSerializationType': 'WFTextTokenAttachment', 'Value': v}
def txt(*parts):
    s, at = '', {}
    for p in parts:
        if isinstance(p, str): s += p
        else: at['{%d, 1}' % len(s)] = p; s += OBJ
    return {'WFSerializationType': 'WFTextTokenString', 'Value': {'string': s, 'attachmentsByRange': at}}
def act(i, **p): return {'WFWorkflowActionIdentifier': i if '.' in i and i.startswith('com.') else 'is.workflow.actions.' + i, 'WFWorkflowActionParameters': p}
def swap(n, src, find, to): return act('text.replace', UUID=uid(n), WFInput=txt(src), WFReplaceTextFind=find, WFReplaceTextReplace=to, WFReplaceTextRegularExpression=True)

USAGE = 'com.apple.intelligenceplatform.IntelligencePlatform.IntelligencePlatformDataActionsAppIntentsExtension.CalculateAppUsageIntent'
item = 'Repeat Item 2'  # the inner loop's item
A = [
    act('gettext', UUID=uid('code'), WFTextActionText=''),
    swap('clean', out('code', 'Text'), r'\s', ''),
    swap('url', out('clean', 'Updated Text'), r'#.*$', ''),
    swap('key', out('clean', 'Updated Text'), r'^.*#', ''),
    act('repeat.count', GroupingIdentifier=uid('gd'), WFControlFlowMode=0, WFRepeatCount=DAYS),
    act('adjustdate', UUID=uid('adj'), WFAdjustOperation='Subtract', WFDate=txt({'Type': 'CurrentDate'}),
        WFDuration={'WFSerializationType': 'WFQuantityFieldValue', 'Value': {'Magnitude': var('Repeat Index'), 'Unit': 'days'}}),
    act('format.date', UUID=uid('fmt'), WFDate=txt(out('adj', 'Adjusted Date')), WFDateFormat='yyyy-MM-dd', WFDateFormatStyle='Custom'),
    act('date', UUID=uid('from'), WFDateActionMode='Specified Date', WFDateActionDate=txt(out('fmt', 'Formatted Date'), ' 00:00:00')),
    act('date', UUID=uid('to'), WFDateActionMode='Specified Date', WFDateActionDate=txt(out('fmt', 'Formatted Date'), ' 23:59:59')),
    act(USAGE, UUID=uid('use'), activityType='all', during='inBetween', startTime=txt(out('from', 'Date')), endTime=txt(out('to', 'Date'))),
    act('conditional', GroupingIdentifier=uid('gi'), WFControlFlowMode=0, WFCondition=100, WFInput={'Type': 'Variable', 'Variable': att(out('use', 'Activity'))}),
    act('repeat.each', GroupingIdentifier=uid('ge'), WFControlFlowMode=0, WFInput=att(out('use', 'Activity'))),
    act('round', UUID=uid('rnd'), WFInput=att(var(item, prop('totalDuration'), MIN)), WFRoundTo='Hundredths'),
    # one line per app:  name | website | minutes ;   (quotes, backslashes and the separators are taken out of names below)
    act('gettext', UUID=uid('nm'), WFTextActionText=txt(var(item, prop('app')))),
    swap('nm2', out('nm', 'Text'), r'["\\|;\p{C}]', ' '),
    act('gettext', UUID=uid('web'), WFTextActionText=txt(var(item, prop('url')))),
    swap('web2', out('web', 'Text'), r'["\\|;\p{C}]', ' '),
    act('gettext', UUID=uid('line'), WFTextActionText=txt(out('nm2', 'Updated Text'), '|', out('web2', 'Updated Text'), '|', out('rnd', 'Rounded Number'))),
    act('repeat.each', GroupingIdentifier=uid('ge'), UUID=uid('lines'), WFControlFlowMode=2),
    act('text.combine', UUID=uid('all'), WFTextSeparator='Custom', WFTextCustomSeparator=';', text=att(out('lines', 'Repeat Results'))),
    act('gettext', UUID=uid('op'), WFTextActionText=txt('{"p":"days/', out('fmt', 'Formatted Date'), '","t":"new","d":{"phone":"', out('all', 'Combined Text'), '"}}')),
    act('appendvariable', WFVariableName='Days', WFInput=att(out('op', 'Text'))),
    act('conditional', GroupingIdentifier=uid('gi'), UUID=uid('gix'), WFControlFlowMode=2),
    act('repeat.count', GroupingIdentifier=uid('gd'), UUID=uid('gdx'), WFControlFlowMode=2),
    act('text.combine', UUID=uid('ops'), WFTextSeparator='Custom', WFTextCustomSeparator=',', text=att(var('Days'))),
    act('gettext', UUID=uid('body'), WFTextActionText=txt('{"k":"', out('key', 'Updated Text'), '","ops":[', out('ops', 'Combined Text'), ']}')),
    act('downloadurl', UUID=uid('post'), WFURL=txt(out('url', 'Updated Text')), WFHTTPMethod='POST', ShowHeaders=False,
        WFHTTPBodyType='File', WFRequestVariable=att(out('body', 'Text'))),
]
W = {
    'WFWorkflowActions': A, 'WFWorkflowName': NAME,
    'WFWorkflowImportQuestions': [{'ActionIndex': 0, 'Category': 'Parameter', 'ParameterKey': 'WFTextActionText', 'DefaultValue': '', 'Text': 'Paste the setup code you copied in your tracker'}],
    'WFWorkflowClientVersion': '4030.0.2', 'WFWorkflowMinimumClientVersion': 900, 'WFWorkflowMinimumClientVersionString': '900',
    'WFWorkflowHasOutputFallback': False, 'WFWorkflowHasShortcutInputVariables': False, 'WFQuickActionSurfaces': [],
    'WFWorkflowIcon': {'WFWorkflowIconGlyphNumber': 61440, 'WFWorkflowIconStartColor': 4282601983},
    'WFWorkflowInputContentItemClasses': ['WFStringContentItem'], 'WFWorkflowOutputContentItemClasses': [], 'WFWorkflowTypes': [],
}
if __name__ == '__main__':
    with open(sys.argv[1], 'wb') as f: plistlib.dump(W, f, fmt=plistlib.FMT_BINARY if not sys.argv[1].endswith('.xml') else plistlib.FMT_XML)
