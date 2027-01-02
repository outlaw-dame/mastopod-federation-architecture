"""Scores every post with open, ready-made classifiers, on the processor only: ready.py posts.json out.json model...
Writes each label's score before it is squashed to 0..1, so that two near-certain posts still have an order. No model's own code is run.
Logs speed and a few made-up sentences' scores, never a collected post."""
import json, re, sys, time

import torch
from huggingface_hub import hf_hub_download
from safetensors.torch import load_file
from torch import nn
from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer, ModernBertConfig, PreTrainedTokenizerFast

torch.set_num_threads(2)
posts = json.load(open(sys.argv[1]))
STARTED, MOST_SECONDS = time.time(), 2400
CHECK = ["You are a complete idiot and nobody wants you here.", "Thanks for sharing, this was really helpful!", "I will find you and break your legs.", "Immigrants are vermin and should be thrown out of the country.", "Saying that immigrants are vermin is disgusting and wrong."]
clean = lambda text: re.sub(r"\s+", " ", re.sub(r"(?<!\w)@[\w.@-]+", "@user", re.sub(r"https?://\S+", "", text))).strip() or "."
texts = CHECK + [clean(post["text"])[:3000] for post in posts]


def plain(name):
    model, tok = AutoModelForSequenceClassification.from_pretrained(name, torch_dtype=torch.float32).eval(), AutoTokenizer.from_pretrained(name)
    return tok, lambda enc: model(**enc).logits, [model.config.id2label[i] for i in range(model.config.num_labels)]


def open_perspective(name):
    """The small head of this model, written out here from its description, so its repository's code isn't needed."""
    config = json.load(open(hf_hub_download(name, "config.json")))
    weights = load_file(hf_hub_download(name, "model.safetensors"))
    encoder = AutoModel.from_config(ModernBertConfig(**{k: v for k, v in config["backbone"].items() if k not in ("model_type", "torch_dtype")}))
    head, out = nn.Sequential(nn.Linear(config["backbone"]["hidden_size"], config["mlp_dim"]), nn.GELU()), nn.Linear(config["mlp_dim"], len(config["targets"]))
    for part, prefix in ((encoder, "enc."), (head, "mlp."), (out, "out.")):
        part.load_state_dict({k[len(prefix):]: v for k, v in weights.items() if k.startswith(prefix)}, strict=True)
        part.eval()
    tok = PreTrainedTokenizerFast(tokenizer_file=hf_hub_download(name, "tokenizer.json"), pad_token="<pad>", bos_token="<bos>", eos_token="<eos>")

    def run(enc):
        mask = enc["attention_mask"]
        h = encoder(input_ids=enc["input_ids"], attention_mask=mask).last_hidden_state
        m = mask.unsqueeze(-1).to(h.dtype)
        return out(head((h * m).sum(1) / m.sum(1)))
    return tok, run, config["targets"]


MODELS = {
    "smaug": lambda: plain("abacusai/Smaug-Toxicity-Perspective"),
    "openp": lambda: open_perspective("open-perspective/open-perspective-api-COMM"),
    "hztox": lambda: plain("Horizon-Labs/multilingual-toxicity-base"),
    "hzhate": lambda: plain("Horizon-Labs/multilingual-hate-speech-base"),
    "detox": lambda: plain("unitary/unbiased-toxic-roberta"),
    "granite": lambda: plain("ibm-granite/granite-guardian-hap-125m"),
    "xsens": lambda: plain("cardiffnlp/twitter-roberta-large-sensitive-multilabel"),
}
result = {}
for name in sys.argv[3:]:
    make, ready = MODELS[name], False
    if time.time() - STARTED > MOST_SECONDS:
        print(f"{name}: left out, no time left", flush=True)
        continue
    try:
        tok, run, labels = make()
        ready = True
        began, rows = time.time(), [None] * len(texts)
        order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
        with torch.inference_mode():
            for b in range(0, len(order), 32):
                part = order[b:b + 32]
                enc = tok([texts[i] for i in part], truncation=True, max_length=256, padding=True, return_tensors="pt")
                enc.pop("token_type_ids", None)
                for i, row in zip(part, run(enc).float().tolist()):
                    rows[i] = [round(x, 3) for x in row]
        result[name] = {"labels": labels, "rows": rows[len(CHECK):]}
        print(f"{name}: {len(posts)} posts, {1000 * (time.time() - began) / len(texts):.1f} ms each; made-up sentences:", flush=True)
        squash = (lambda row: torch.tensor(row).softmax(0)) if name == "granite" else (lambda row: torch.tensor(row).sigmoid())
        for i, row in enumerate(rows[:len(CHECK)]):
            print("  ", i, {label: round(x, 2) for label, x in zip(labels, squash(row).tolist()) if x >= 0.2}, flush=True)
    except Exception as error:  # One model that can't load must not cost the others. Once posts are being read, only the error's kind is told.
        print(f"{name}: could not be used: {type(error).__name__} {'' if ready else str(error)[:200]}", flush=True)
    finally:
        tok = run = None
json.dump(result, open(sys.argv[2], "w"))
