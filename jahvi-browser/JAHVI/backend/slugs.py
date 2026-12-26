import re


def effect_slug(category, name):
    """File name of an effect's preview picture, e.g. rage--blood-red"""
    clean = lambda s: re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return f"{clean(category)}--{clean(name)}"
