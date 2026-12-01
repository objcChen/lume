FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY --chmod=0644 clipboard.py clipboard_storage.py identity.py integrated.py model_gateway.py registration.py shared.py schema.sql ./
USER 65534:65534
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "shared.py"]
