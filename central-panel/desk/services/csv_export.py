def safe_csv_cell(value):
    """Prevent untrusted text from being evaluated as a spreadsheet formula."""
    if isinstance(value, str) and value.lstrip(' \t\r\n').startswith(('=', '+', '-', '@')):
        return "'" + value
    return value
