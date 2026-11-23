from openai import OpenAI

client = OpenAI(
  base_url="https://openrouter.ai/api/v1",
  api_key="",
)

# First API call with reasoning
response = client.chat.completions.create(
  model="baidu/ernie-5.5-flash-preview:free",
  messages=[
          {
            "role": "user",
            "content": "what is the best car in china and why write an eassy on elephant"
          }
        ],
  extra_body={"reasoning": {"enabled": True}}
)

# Extract the assistant message with reasoning_details
response = response.choices[0].message

print("="*50)
print("🟢 Final Answer:")
print(response.content)
print("="*50)

# Preserve the assistant message with reasoning_details
messages = [
  {"role": "user", "content": "what is the best car in china and why write an eassy on elephant "},
  {
    "role": "assistant",
    "content": response.content,
    "reasoning_details": response.reasoning_details  # Pass back unmodified
  },
  {"role": "user", "content": "Are you sure? Think carefully."}
]

# Second API call - model continues reasoning from where it left off
response2 = client.chat.completions.create(
  model="baidu/ernie-5.5-flash-preview:free",
  messages=messages,
  extra_body={"reasoning": {"enabled": True}}
)
second_message = response2.choices[0].message
print("="*50)
print("🟢 Final Answer:")
print(second_message.content)
print("="*50)
