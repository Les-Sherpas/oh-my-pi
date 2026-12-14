`{{id}}` was mid-turn when its parent's process ended, and it cannot go on: {{reason}}. It had made {{requests}} requests. Below is what it had produced; its transcript is `history://{{id}}`.
{% for section in sections %}

## Yield{% if section.labels %} [{{ section.labels }}]{% endif %}

```json
{{ section.data }}
```
{% endfor %}
{% if lastText %}

## Latest assistant text

{{lastText}}
{% endif %}
{% if empty %}

It had produced nothing yet.
{% endif %}
