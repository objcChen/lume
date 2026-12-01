"""Rebuild the two shareable iOS templates with the macOS Shortcuts signer."""
import plistlib
import subprocess
import tempfile
import uuid
from pathlib import Path

DEST = Path(__file__).resolve().parents[1] / "ClipboardShortcuts"
ENDPOINT = "https://lume.objchen.cn/family-api/v2/clipboard"


def token_string(value, prefix=""):
    if isinstance(value, str):
        text = {"string": value}
    else:
        text = {"string": prefix + "\ufffc", "attachmentsByRange": {"{%d, 1}" % len(prefix): value["Value"]}}
    return {"WFSerializationType": "WFTextTokenString", "Value": text}


def dictionary(entries):
    items = [{"WFKey": token_string(key), "WFItemType": 0, "WFValue": value}
             for key, value in entries.items()]
    return {"WFSerializationType": "WFDictionaryFieldValue", "Value": {"WFDictionaryFieldValueItems": items}}


def workflow(push):
    name = "发送到 Lume 剪贴板" if push else "从 Lume 剪贴板粘贴"
    actions = []

    def action(identifier, **params):
        uid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"lume/{name}/{len(actions)}/{identifier}")).upper()
        output_name = {
            "gettext": "文本", "text.match": "匹配项", "getclipboard": "剪贴板",
            "getitemtype": "类型", "url": "URL", "detect.text": "文本",
            "base64encode": "Base64",
            "downloadurl": "响应", "getvalueforkey": "字典值"
        }.get(identifier, identifier)
        actions.append({"WFWorkflowActionIdentifier": "is.workflow.actions." + identifier,
                        "WFWorkflowActionParameters": {"UUID": uid, **params}})
        return {"WFSerializationType": "WFTextTokenAttachment", "Value": {"Type": "ActionOutput", "OutputUUID": uid, "OutputName": output_name}}

    def conditional(value, code, **other):
        group = str(uuid.uuid5(uuid.NAMESPACE_URL, f"lume/{name}/if/{len(actions)}")).upper()
        action("conditional", WFInput={"Type": "Variable", "Variable": value}, WFCondition=code,
               GroupingIdentifier=group, WFControlFlowMode=0, **other)
        return group

    def end(group):
        action("conditional", GroupingIdentifier=group, WFControlFlowMode=2)

    def stop(message):
        action("notification", WFNotificationActionTitle="Lume", WFNotificationActionBody=message)
        action("exit")

    def require_value(value, message):
        group = conditional(value, 101)  # does not have any value
        stop(message)
        end(group)

    endpoint = action("gettext", WFTextActionText=ENDPOINT)
    token = action("gettext", WFTextActionText="")
    require_value(action("text.match", WFMatchTextPattern=r"^https://[^\s?#]+/v2/clipboard$",
                         text=token_string(endpoint)), "请在快捷指令中填写 HTTPS 剪贴板 API 地址")
    require_value(action("text.match", WFMatchTextPattern=r"^lcb_[A-Za-z0-9_-]{43}$",
                         text=token_string(token)), "请在快捷指令中填写 Lume 剪贴板凭证")
    request = {"WFURL": token_string(endpoint), "WFHTTPMethod": "PUT" if push else "GET",
               "WFHTTPHeaders": dictionary({"Authorization": token_string(token, "Bearer ")})}
    if push:
        clipboard = action("getclipboard")
        # Compare system-provided type names, which vary with the device language.
        kind = action("getitemtype", WFInput=clipboard)
        text_kind = action("getitemtype", WFInput=endpoint)
        url_kind = action("getitemtype", WFInput=action("url", WFURLActionURL=ENDPOINT))
        non_text = conditional(kind, 5, WFConditionalActionString=token_string(text_kind))
        non_url = conditional(kind, 5, WFConditionalActionString=token_string(url_kind))
        stop("当前剪贴板无文本内容")
        end(non_url)
        end(non_text)
        content = action("detect.text", WFInput=clipboard)
        require_value(content, "当前剪贴板无文本内容")
        # 65,536 bytes encode to 87,384 base64 characters ending in two padding bytes.
        # Checking encoded bytes avoids a locale-dependent file size or Unicode character count.
        encoded = action("base64encode", WFInput=content, WFBase64LineBreakMode="None")
        valid_size = action("text.match", text=token_string(encoded),
                            WFMatchTextPattern=r"^(?:.{1,87380}|.{87382}==)$")
        require_value(valid_size, "文本超过 64 KB 上限")
        request.update(WFHTTPBodyType="JSON", WFJSONValues=dictionary({
            "content": token_string(content), "deviceName": token_string("iOS 快捷指令")}))
    response = action("downloadurl", **request)
    require_value(response, "云端剪贴板为空" if not push else "上传失败")
    value = action("getvalueforkey", WFInput=response, WFDictionaryKey="revision" if push else "content")
    require_value(value, "凭证已失效或内容无效，请检查 Lume 剪贴板设置")
    if not push:
        action("setclipboard", WFInput=value)
    action("notification", WFNotificationActionTitle="Lume",
           WFNotificationActionBody="已推送到云端剪贴板" if push else "已复制最新文本")
    questions = [{"ActionIndex": i, "Category": "Parameter", "ParameterKey": "WFTextActionText",
                  "Text": prompt, "DefaultValue": default}
                 for i, (prompt, default) in enumerate([
                     ("填写 Lume 设置中显示的完整 HTTPS 剪贴板 API 地址", ENDPOINT),
                     ("粘贴 Lume 设置中复制的剪贴板 Token", "")])]
    return {"WFWorkflowName": name, "WFWorkflowClientVersion": "3030.0.4",
            "WFWorkflowMinimumClientVersion": 900, "WFWorkflowIcon": {
                "WFWorkflowIconStartColor": 946986751, "WFWorkflowIconGlyphNumber": 59711},
            "WFWorkflowTypes": [], "WFWorkflowImportQuestions": questions, "WFWorkflowActions": actions}


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as scratch:
        for push in (True, False):
            data = workflow(push)
            source = Path(scratch) / (data["WFWorkflowName"] + ".shortcut")
            source.write_bytes(plistlib.dumps(data, fmt=plistlib.FMT_BINARY))
            target = Path(scratch) / "signed" / source.name
            target.parent.mkdir(exist_ok=True)
            subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input", source,
                            "--output", target], check=True)
            (DEST / source.name).write_bytes(target.read_bytes())
